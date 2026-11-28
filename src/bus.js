// In-process event bus: calls -> dashboard live feed, campaigns.
import { EventEmitter } from "node:events";
export const bus = new EventEmitter();
bus.setMaxListeners(100);
