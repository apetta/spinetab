import { createRuntime } from "spinetab/runtime";
import { serveSharedWorker } from "spinetab/worker";

serveSharedWorker(() => createRuntime({ adapters: [] }));
