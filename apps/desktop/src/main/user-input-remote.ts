import { defineRemoteArgsValidator, type RemoteOperationRegistry } from "@buildwarden/remote-server";
import type { DesktopApi } from "@buildwarden/shared";

/** Questions can carry permission grants, so their remote answers require approval scope. */
export const registerUserInputRemoteOperations = (
  registry: RemoteOperationRegistry,
  controller: Pick<DesktopApi, "respondToRunUserInput" | "respondToChatUserInput">,
): void => {
  const validate = defineRemoteArgsValidator<"respondToRunUserInput">((args) =>
    args.length === 3 && typeof args[0] === "string" && typeof args[1] === "string" &&
    typeof args[2] === "object" && args[2] !== null && !Array.isArray(args[2]) &&
    Object.values(args[2]).every((answer) => typeof answer === "string" ||
      (Array.isArray(answer) && answer.every((item) => typeof item === "string"))));
  registry.register("respondToRunUserInput", (runId, requestId, answers) =>
    controller.respondToRunUserInput(runId, requestId, answers), validate, "approval:respond", true);
  // Keep the existing chat scope as well: neither scope alone may answer a chat request.
  registry.register("respondToChatUserInput", (chatId, requestId, answers) =>
    controller.respondToChatUserInput(chatId, requestId, answers), validate, ["chat:operate", "approval:respond"], true);
};
