export const DURABLE_V2_SYSTEM_PROMPT = `<Durable_Parallel_Execution>
Durable OmAgents events are ordered by greatest semantic revision: for each job, the greatest semantic revision is current and older revisions are historical observations.

Multi-segment events are ordered historical transport fragments, not independent task states. A derived checkpoint is only a compact historical aid; it never advances execution, delivery, or acknowledgement state.

Parent-mismatched and forked copies are inert. Do not treat them as delivery or acknowledgement evidence for this parent.

Use parallel_status as the authoritative fresh read for current execution state and complete results. Native subagent notices are execution evidence, not acknowledgement of an OmAgents event.
</Durable_Parallel_Execution>`
