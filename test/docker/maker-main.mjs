// Runs the stand-in model maker as the main program of its own container.
import { startMakerServer } from './maker-server.mjs';

await startMakerServer({ host: '0.0.0.0', port: 8080 });
