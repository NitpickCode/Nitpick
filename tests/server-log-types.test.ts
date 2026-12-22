import type { ServerLogFields } from "../server/src/types";

const validFields: ServerLogFields = {
  deliveryId: "delivery-id",
  repositoryId: 123,
  pullNumber: 42,
  outcome: "reviewed",
};

// @ts-expect-error PR text is not an allowed structured log field.
const unsafeFields: ServerLogFields = { pullRequestBody: "PR content" };

void validFields;
void unsafeFields;
