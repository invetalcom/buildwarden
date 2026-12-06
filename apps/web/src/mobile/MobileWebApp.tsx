import { useCallback } from "react";
import type { BuildWardenClient } from "@buildwarden/renderer";
import { IntegratedRemoteApp } from "../instances/IntegratedRemoteApp";
import { MobileShell } from "./MobileShell";
import "./styles/mobile.css";

/** A stable `disconnect` keeps the mobile app context from changing on every registry refresh. */
const MobileApp = ({ client, manage }: { client: BuildWardenClient; manage: () => void }) => {
  const disconnect = useCallback(async () => manage(), [manage]);
  return <MobileShell client={client} disconnect={disconnect} />;
};

const MobileWebApp = () => <IntegratedRemoteApp standaloneNotifications>{(client, manage) => <MobileApp client={client} manage={manage} />}</IntegratedRemoteApp>;
export default MobileWebApp;
