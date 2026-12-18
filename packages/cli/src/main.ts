import { main } from "./cli.js";

void main(process.argv.slice(2)).then((code) => {
  process.exit(code);
});
