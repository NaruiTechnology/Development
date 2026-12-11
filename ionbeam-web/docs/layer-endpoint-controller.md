# Layer endpoint controller draft

The Profile card can save a controller draft with its saved gray profile. The draft identifies a transition sample and stores a dose tolerance, optional hard dose guard, and number of passes after confirmation. Select a gray boundary, edit the settings, and choose **Save controller**. **Play saved profile** runs the decision logic offline; it does not run an exposure. Replay profiles without dose use sample positions as simulated dose and remain preview-only. An unresolved Link action on the target cannot be saved as an automated target.

The draft is stored in the existing profile JSON document. Existing profiles without a controller remain readable. The profile history database currently permits only one mutable record per equipment, region and technology node: controller drafts are not immutable revisions and this scope is not a geometry compatibility check. A current saved profile can be overwritten by another pattern in the same scope. Pattern identity alone does not qualify a hardware reference.

## Production status

Hardware arming and production execution are **not implemented**. The live exposure loop does not yet consume this controller, the decision code does not independently verify blanking or actual delivered dose, and a profile acquisition may itself expose the sample. Do not use the offline guard or preview result as a hardware stop condition. Metal and Link process semantics remain unresolved.

A backend coordinator core now serializes bounded mockable pass/capture/decision/audit operations and requires a lease and verified blank callback. It is not registered to an API or connected to the Glasgow service; its adapter and hardware behavior are not validated.

Before hardware enablement, connect and validate backend-owned serialized run control, immutable reference/controller/run revisions with full equipment and geometry compatibility, pre-pass dose limits including imaging dose and uncertainty, verified blank/stop and interlock behavior, explicit operator confirmation, durable decisions and audit, and hardware-in-the-loop/controlled specimen qualification. The production design PDF in the accompanying task describes the proposed sequence and acceptance work.
