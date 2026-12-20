import { RUNTIME_DESCRIPTOR_VERSION_FENCE } from "../dist/src/artifact-versions.js";
import { queryId } from "../dist/src/query-id.js";
import { DEFAULT_TEMPORAL_POLICY } from "../dist/src/temporal.js";

export function readDescriptors(...queries) {
  return {
    ...RUNTIME_DESCRIPTOR_VERSION_FENCE,
    configHash: "postgres-smoke",
    temporal: DEFAULT_TEMPORAL_POLICY,
    types: {},
    profiles: {},
    queries: Object.fromEntries(queries.map(query => [queryId(query), { nativeRead: true, params: [] }])),
  };
}
