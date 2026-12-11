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
}
export type EndpointDecision = {kind: "continue" | "target"} | {kind: "hold"; reason: string};
export interface EndpointAdapter<Sample> {
  acquireLease(runId: string): Promise<void>;
  releaseLease(runId: string): Promise<void>;
  /** Reject if mode, reference, calibration, geometry or other prerequisites do not match. */
  validate(plan: Readonly<EndpointPlan>): Promise<void>;
  /** Request blank and resolve true only after the adapter has verified the required state. */
  blankAndVerify(): Promise<boolean>;
  /** Baseline exposure is accounted for before any milling pass. */
  baseline(signal: AbortSignal): Promise<{dose: number; sample: Sample}>;
  expose(pass: number, signal: AbortSignal): Promise<{dose: number; complete: boolean}>;
  capture(pass: number, signal: AbortSignal): Promise<{dose: number; sample: Sample}>;
  decide(pass: number, dose: number, sample: Sample): Promise<EndpointDecision>;
  /** Must durably commit before the next pass is allowed. */
  audit(event: EndpointEvent): Promise<void>;
  /** Cancel the active owned request, without aborting another session. */
  abort(): Promise<void>;
}
export interface EndpointEvent {
  runId: string;
  kind: "baseline" | "decision" | "terminal";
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
    this.plan = Object.freeze({...plan});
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
      await this.adapter.acquireLease(this.plan.runId); lease = true;
      await this.adapter.validate(this.plan);
      if (this.stopRequested) throw new Error("Operator stop");
      if (!await this.adapter.blankAndVerify()) throw new Error("Blank state is unverified.");
      if (this.stopRequested) throw new Error("Operator stop");
      if (this.plan.maxProfileDose > this.plan.hardDoseLimit) throw new Error("Baseline exceeds dose guard.");
      doseInFlight = true;
      const baseline = await this.adapter.baseline(this.abortController.signal);
      checkDose(baseline.dose, this.plan.maxProfileDose);
      doseInFlight = false;
      await this.adapter.audit({runId: this.plan.runId, kind: "baseline", pass, dose});
      for (let next = 1; next <= this.plan.maxPasses; next++) {
        if (this.stopRequested) throw new Error("Operator stop");
        if (dose + this.plan.maxPassDose + this.plan.maxProfileDose > this.plan.hardDoseLimit) {
          status = "hold"; reason = "Next pass and profile exceed dose guard"; break;
        }
        doseInFlight = true;
        const exposed = await this.adapter.expose(next, this.abortController.signal);
        checkDose(exposed.dose, this.plan.maxPassDose);
        if (!exposed.complete) throw new Error("Pass delivery is incomplete or uncertain.");
        doseInFlight = false;
        pass = next;
        if (this.stopRequested) throw new Error("Operator stop");
        if (!await this.adapter.blankAndVerify()) throw new Error("Blank state is unverified.");
        if (this.stopRequested) throw new Error("Operator stop");
        doseInFlight = true;
        const captured = await this.adapter.capture(pass, this.abortController.signal);
        checkDose(captured.dose, this.plan.maxProfileDose);
        doseInFlight = false;
        if (this.stopRequested) throw new Error("Operator stop");
        const decision = await this.adapter.decide(pass, dose, captured.sample);
        if (!decision || !["continue", "target", "hold"].includes(decision.kind) ||
            (decision.kind === "hold" && !decision.reason)) throw new Error("Invalid endpoint decision.");
        await this.adapter.audit({runId: this.plan.runId, kind: "decision", pass, dose, decision});
        if (this.stopRequested) throw new Error("Operator stop");
        if (decision.kind === "hold") { status = "hold"; reason = decision.reason; break; }
        if (decision.kind === "target") { status = "target"; reason = "Target confirmed"; break; }
        if (next === this.plan.maxPasses) { status = "hold"; reason = "Pass limit reached"; }
      }
    } catch (error) {
      status = this.stopRequested && !doseInFlight ? "stopped" : "fault";
      reason = doseInFlight ? "Exposure or profile dose is incomplete or uncertain" : error instanceof Error ? error.message : String(error);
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
