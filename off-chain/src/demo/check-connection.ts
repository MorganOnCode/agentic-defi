import { demoEnvFiles, describeConnection, loadEnv } from "../node.js";

// The connection the demo agent and seller will use, from their files alone.
// loadEnv stops when it differs from CARDANO_INIT_EXPECT_CONNECTION, so the
// demo script runs this before it funds anything.
console.log(`Demo processes: ${describeConnection(loadEnv(demoEnvFiles()))}`);
