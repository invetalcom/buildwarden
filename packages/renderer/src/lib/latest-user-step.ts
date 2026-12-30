import { parseStepMetadataJson } from "./parse-step-metadata";

type StepWithMetadata = { metadataJson: string; createdAt: string };

/** The last step the user sent, searched from the end so a long history is not copied or parsed. */
export const findLatestUserStep = <T extends Pick<StepWithMetadata, "metadataJson">>(steps: readonly T[]): T | undefined => {
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const step = steps[index]!;
    if (parseStepMetadataJson(step.metadataJson).source === "user") return step;
  }
  return undefined;
};

/** The newest user step sent with this command; of several with the same time, the first one. */
export const findNewestUserStepForCommand = <T extends StepWithMetadata>(steps: readonly T[], commandType: string): T | undefined => {
  let newest: T | undefined;
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const step = steps[index]!;
    if (newest && step.createdAt < newest.createdAt) continue;
    const metadata = parseStepMetadataJson(step.metadataJson);
    if (metadata.source === "user" && metadata.commandType === commandType) newest = step;
  }
  return newest;
};
