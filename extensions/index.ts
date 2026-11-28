import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerCoordinatorExtension } from "../src/extension/coordinator.js";
import { registerWorkerExtension } from "../src/extension/worker.js";

export default function piSwarmExtension(pi: ExtensionAPI): void {
    if (process.env.PI_SWARM_ROLE === "worker") {
        registerWorkerExtension(pi);
    } else {
        registerCoordinatorExtension(pi);
    }
}
