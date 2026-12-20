import {createRecessJournal, productionRecess, type RecessCalibration} from "./recessProduction";
/**
 * Serialized endpoint execution core. No hardware adapter or route is registered:
 * callers must provide verified equipment operations and a durable audit sink.
 * A coordinator instance is single-use and is not a substitute for interlocks.
 */
export interface EndpointPlan {
  runId: string;
  referenceVersion: string;
  controllerVersion: string;
  hardDoseLimit: number;
  maxPassDose: number;
  maxProfileDose: number;
  maxPasses: number;
  recess?: Readonly<RecessCalibration>;
}
export type EndpointDecision = {kind: "continue" | "target"; confirmedTarget?: string; referenceVersion?: string} | {kind: "hold"; reason: string};
/** Must be collected for the owned command, never from a cached /status snapshot. */
export interface DeliveryReceipt {
  runId: string;
  pass: number;
  operation: "baseline" | "expose" | "capture" | "recess";
  selectorEvent: string;
  measured: boolean;
  dwell?: number;
}
type Delivery = {dose: number; complete: boolean; receipt?: DeliveryReceipt};
type Observation<Sample> = {dose: number; sample: Sample; receipt?: DeliveryReceipt};
export interface EndpointAdapter<Sample> {
  acquireLease(runId: string): Promise<void>;
  releaseLease(runId: string): Promise<void>;
  /** Reject if mode, reference, calibration, geometry or other prerequisites do not match. */
  validate(plan: Readonly<EndpointPlan>): Promise<void>;
  /** Request blank and resolve true only after the adapter has verified the required state. */
  blankAndVerify(): Promise<boolean>;
  /** Baseline exposure is accounted for before any milling pass. */
  baseline(signal: AbortSignal): Promise<Observation<Sample>>;
  expose(pass: number, signal: AbortSignal): Promise<Delivery>;
  capture(pass: number, signal: AbortSignal): Promise<Observation<Sample>>;
  decide(pass: number, dose: number, sample: Sample): Promise<EndpointDecision>;
  /** Must durably commit before the next pass is allowed. */
  audit(event: EndpointEvent): Promise<void>;
  /** Only a qualified adapter may provide these operations. Recheck the calibration,
   * reference, equipment, interlocks, operator approval and registration while blanked. */
  verifyRecess?(plan: Readonly<EndpointPlan>, pass: number): Promise<boolean>;
  exposeRecess?(pass: number, dwell: number, signal: AbortSignal): Promise<Delivery>;
  /** Cancel the active owned request, without aborting another session. */
  abort(): Promise<void>;
}
export interface EndpointEvent {
  runId: string;
  kind: "baseline" | "decision" | "recess-start" | "recess-complete" | "terminal";
  dwell?: number;
  delivered?: number;
  receipts?: DeliveryReceipt[];
  pass: number;
  dose: number;
  decision?: EndpointDecision;
  result?: EndpointResult;
}
export type EndpointResult = {status: "target" | "stopped" | "hold" | "fault"; reason: string; pass: number; dose: number; blankVerified: boolean};

function nonnegative(value: number): boolean { return Number.isFinite(value) && value >= 0; }

export class ProfileEndpointCoordinator<Sample> {
  readonly plan: Readonly<EndpointPlan>;
  private started = false;
  private closing = false;
  private stopRequested = false;
  private abortController = new AbortController();
  private stopPromise: Promise<void> | null = null;

  constructor(plan: EndpointPlan, private readonly adapter: EndpointAdapter<Sample>) {
    if (!plan.runId || !plan.referenceVersion || !plan.controllerVersion ||
        !Number.isFinite(plan.hardDoseLimit) || plan.hardDoseLimit <= 0 ||
        !nonnegative(plan.maxPassDose) || plan.maxPassDose === 0 || !nonnegative(plan.maxProfileDose) ||
        !Number.isSafeInteger(plan.maxPasses) || plan.maxPasses <= 0)
      throw new Error("Invalid endpoint plan.");
    this.plan = Object.freeze({...plan, ...(plan.recess ? {recess: Object.freeze({...plan.recess})} : {})});
    if (this.plan.recess) productionRecess(this.plan, this.plan.recess);
  }

  requestStop(): Promise<void> {
    if (!this.started) return Promise.reject(new Error("Endpoint run has not started."));
    if (this.closing) return Promise.resolve();
    if (!this.stopPromise) {
      this.stopRequested = true;
      this.abortController.abort();
      this.stopPromise = this.adapter.abort();
    }
    return this.stopPromise;
  }

  async run(): Promise<EndpointResult> {
    if (this.started) throw new Error("Endpoint run already started.");
    this.started = true;
    let lease = false, pass = 0, dose = 0, doseInFlight = false;
    let status: EndpointResult["status"] = "fault", reason = "Run did not complete";
    let blankVerified = false;
    const checkDose = (value: number, maximum: number) => {
      if (!nonnegative(value) || value > maximum) throw new Error("Dose unavailable or exceeds its declared bound.");
      dose += value;
      if (!Number.isFinite(dose) || dose > this.plan.hardDoseLimit) throw new Error("Dose guard exceeded.");
    };
    try {
      const c = this.plan.recess;
      const schedule = c && productionRecess(this.plan, c);
      const verifyReceipt = (receipt: DeliveryReceipt | undefined, operation: DeliveryReceipt["operation"],
          index: number, measuredDose: number, dwell?: number) => {
        if (!c || !schedule) return;
        if (!receipt || receipt.runId !== this.plan.runId || receipt.pass !== index ||
            receipt.operation !== operation || receipt.selectorEvent !== "release_acknowledged" ||
            receipt.measured !== true || (dwell !== undefined && receipt.dwell !== dwell))
          throw new Error("Missing or mismatched release and measurement receipt.");
        if (dwell !== undefined) {
          const expected = schedule.dosePerPass * (dwell + 1) / (c.dwell + 1);
          if (Math.abs(measuredDose - expected) > expected * (c.doseTolerance + 8 * Number.EPSILON))
            throw new Error("Measured dose is outside calibration tolerance.");
        }
      };
      if (c && (!this.adapter.verifyRecess || !this.adapter.exposeRecess))
        throw new Error("Recess equipment capabilities unavailable.");
      await this.adapter.acquireLease(this.plan.runId); lease = true;
      await this.adapter.validate(this.plan);
      if (this.stopRequested) throw new Error("Operator stop");
      if (!await this.adapter.blankAndVerify()) throw new Error("Blank state is unverified.");
      if (this.stopRequested) throw new Error("Operator stop");
      if (c && !await this.adapter.verifyRecess!(this.plan, 0)) throw new Error("Recess preflight failed.");
      if (this.stopRequested) throw new Error("Operator stop");
      if (this.plan.maxProfileDose > this.plan.hardDoseLimit) throw new Error("Baseline exceeds dose guard.");
      doseInFlight = true;
      const baseline = await this.adapter.baseline(this.abortController.signal);
      checkDose(baseline.dose, this.plan.maxProfileDose);
      verifyReceipt(baseline.receipt, "baseline", 0, baseline.dose);
      if (c && !await this.adapter.blankAndVerify()) throw new Error("Unverified baseline blank state.");
      doseInFlight = false;
      await this.adapter.audit({runId: this.plan.runId, kind: "baseline", pass, dose, ...(c && {receipts:[baseline.receipt!]})});
      for (let next = 1; next <= this.plan.maxPasses; next++) {
        if (this.stopRequested) throw new Error("Operator stop");
        if (dose + this.plan.maxPassDose + this.plan.maxProfileDose > this.plan.hardDoseLimit) {
          status = "hold"; reason = "Next pass and profile exceed dose guard"; break;
        }
        if (c && (!await this.adapter.blankAndVerify() || !await this.adapter.verifyRecess!(this.plan, pass)))
          throw new Error("Equipment registration or blank state unverified.");
        if (this.stopRequested) throw new Error("Operator stop");
        doseInFlight = true;
        const exposed = await this.adapter.expose(next, this.abortController.signal);
        checkDose(exposed.dose, this.plan.maxPassDose);
        verifyReceipt(exposed.receipt, "expose", next, exposed.dose, c?.dwell);
        if (!exposed.complete || (c && !exposed.dose)) throw new Error("Pass delivery is incomplete or uncertain.");
        doseInFlight = false;
        pass = next;
        if (this.stopRequested) throw new Error("Operator stop");
        if (!await this.adapter.blankAndVerify()) throw new Error("Blank state is unverified.");
        if (this.stopRequested) throw new Error("Operator stop");
        doseInFlight = true;
        const captured = await this.adapter.capture(pass, this.abortController.signal);
        checkDose(captured.dose, this.plan.maxProfileDose);
        verifyReceipt(captured.receipt, "capture", pass, captured.dose);
        if (c && !await this.adapter.blankAndVerify()) throw new Error("Unverified capture blank state.");
        doseInFlight = false;
        if (this.stopRequested) throw new Error("Operator stop");
        const decision = await this.adapter.decide(pass, dose, captured.sample);
        if (!decision || !["continue", "target", "hold"].includes(decision.kind) ||
            (decision.kind === "hold" && !decision.reason)) throw new Error("Invalid endpoint decision.");
        await this.adapter.audit({runId: this.plan.runId, kind: "decision", pass, dose, decision,
          ...(c && {delivered:exposed.dose, receipts:[exposed.receipt!, captured.receipt!]})});
        if (this.stopRequested) throw new Error("Operator stop");
        if (decision.kind === "hold") { status = "hold"; reason = decision.reason; break; }
        if (decision.kind === "target") {
          if (c && (decision.confirmedTarget !== c.target || decision.referenceVersion !== this.plan.referenceVersion)) {
            status = "hold"; reason = "Live target or reference revision mismatch"; break;
          }
          if (c && schedule && schedule.passes) {
            // Reserve the entire tail before starting it. The dose cap is an upper
            // bound per pass even when the requested final dwell is shorter.
            if (pass + schedule.passes > this.plan.maxPasses ||
                dose + schedule.passes * this.plan.maxPassDose > this.plan.hardDoseLimit) {
              status = "hold"; reason = "Insufficient remaining recess allowance"; break;
            }
            for (let extra = 1; extra <= schedule.passes; extra++) {
              if (this.stopRequested) throw new Error("Operator stop");
              if (!await this.adapter.blankAndVerify() || !await this.adapter.verifyRecess!(this.plan, pass))
                throw new Error("Recess registration, calibration or blank state unverified.");
              const dwell = extra === schedule.passes ? schedule.finalDwell! : c.dwell;
              await this.adapter.audit({runId: this.plan.runId, kind: "recess-start", pass: pass + 1, dose, dwell});
              if (this.stopRequested) throw new Error("Operator stop");
              doseInFlight = true;
              const delivered = await this.adapter.exposeRecess!(pass + 1, dwell, this.abortController.signal);
              checkDose(delivered.dose, this.plan.maxPassDose);
              verifyReceipt(delivered.receipt, "recess", pass + 1, delivered.dose, dwell);
              if (!delivered.complete || !delivered.dose) throw new Error("Unverified recess delivery.");
              doseInFlight = false;
              pass++;
              if (!await this.adapter.blankAndVerify()) throw new Error("Recess blank state unverified.");
              await this.adapter.audit({runId: this.plan.runId, kind: "recess-complete", pass, dose, dwell, delivered: delivered.dose, receipts:[delivered.receipt!]});
              if (this.stopRequested) throw new Error("Operator stop");
            }
          }
          status = "target"; reason = schedule?.passes ? "Recess completed" : "Target confirmed"; break;
        }
        if (next === this.plan.maxPasses) { status = "hold"; reason = "Pass limit reached"; }
      }
    } catch (error) {
      status = this.stopRequested && !doseInFlight ? "stopped" : "fault";
      const detail = error instanceof Error ? error.message : String(error);
      reason = doseInFlight ? "Exposure or profile dose is incomplete or uncertain. " + detail : detail;
    } finally {
      this.closing = true;
      try { await this.stopPromise; } catch { status = "fault"; reason = "Abort failed"; }
      // Only an acquired equipment lease permits operations on that equipment.
      if (lease) {
        try { blankVerified = await this.adapter.blankAndVerify(); } catch { blankVerified = false; }
        if (!blankVerified) { status = "fault"; reason = "Blank state is unverified"; }
      }
      if (lease) try { await this.adapter.releaseLease(this.plan.runId); }
      catch { status = "fault"; reason = "Lease release failed"; }
      const result: EndpointResult = {status, reason, pass, dose, blankVerified};
      try { await this.adapter.audit({runId: this.plan.runId, kind: "terminal", pass, dose, result}); }
      catch { status = "fault"; reason = "Terminal audit failed"; }
    }
    return {status, reason, pass, dose, blankVerified};
  }
}

/** Only backend-owned plans may enter this path. There is no HTTP exposure
 * endpoint until an instrument can supply verified interlocks and measurements. */
export async function runQualifiedRecess<Sample>(plan: EndpointPlan, adapter: EndpointAdapter<Sample>,
    directory: string, signal: AbortSignal) {
  if (process.env.IONBEAM_PRODUCTION_RECESS !== "1" || !plan.recess ||
      !adapter.verifyRecess || !adapter.exposeRecess) throw new Error("Production recess is locked.");
  signal.throwIfAborted();
  const frozen = Object.freeze({...plan, recess: Object.freeze({...plan.recess})});
  const journal = await createRecessJournal(directory, frozen);
  try {
    const coordinator = new ProfileEndpointCoordinator<Sample>(frozen, {
      acquireLease: id => adapter.acquireLease(id), releaseLease: id => adapter.releaseLease(id),
      validate: p => adapter.validate(p), blankAndVerify: () => adapter.blankAndVerify(),
      baseline: s => adapter.baseline(s), expose: (p,s) => adapter.expose(p,s),
      capture: (p,s) => adapter.capture(p,s), decide: (p,d,s) => adapter.decide(p,d,s),
      verifyRecess: (p,n) => adapter.verifyRecess!(p,n),
      exposeRecess: (p,d,s) => adapter.exposeRecess!(p,d,s),
      abort: () => adapter.abort(),
      audit: async event => { await journal.audit(event); await adapter.audit(event); }
    });
    const stop = () => { void coordinator.requestStop().catch(() => {}); };
    signal.throwIfAborted();
    signal.addEventListener("abort", stop, {once: true});
    try { return await coordinator.run(); }
    finally { signal.removeEventListener("abort", stop); }
  } finally { await journal.close(); }
}
