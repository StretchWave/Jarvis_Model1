// Standalone Node entry used by the detached desktop launcher.
const { pathToFileURL } = require("node:url");
const path = require("node:path");
import(pathToFileURL(path.join(__dirname, "../src/service.ts")).href)
  .then(({ runService }) => runService())
  .catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
