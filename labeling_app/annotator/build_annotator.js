// Builds the annotator's copy of the labeling app: one HTML file that opens with a double-click (no server, nothing to
// install), in a folder to copy to each annotator. From labeling_app/:
//   npm run annotator              ->  annotator/dist/Practice Labeling/ (Start Labeling.html, READ ME FIRST.txt)
//   npm run annotator -- --zip     ->  also annotator/dist/Practice Labeling.zip
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url)), PUBLIC = path.join(HERE, "..", "public");
const read = (...p) => fs.readFileSync(path.join(...p), "utf8").replace(/\r\n/g, "\n");
const bytes = fs.readFileSync(path.join(PUBLIC, "data", "problems.json"));
const data = JSON.parse(bytes);
const sample = { n: data.meta.n, seed: data.meta.seed, problems_file_sha1: crypto.createHash("sha1").update(bytes).digest("hex") };
const script = code => { if (/<\/script/i.test(code)) throw new Error("code contains </script"); return `<script>\n${code}\n</script>`; };
const asCode = v => JSON.stringify(v).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Math Practice Labeling</title>
<style>
${read(PUBLIC, "style.css")}
${read(HERE, "annotator.css")}
</style>
</head>
<body>
${read(HERE, "page.html")}
${script(`const PROBLEM_DATA = ${asCode(data)};\nconst SAMPLE = ${asCode(sample)};`)}
${script(read(PUBLIC, "practices.js"))}
${script(read(PUBLIC, "labeling.js"))}
${script(read(HERE, "annotator.js"))}
</body>
</html>
`;
const DIST = path.join(HERE, "dist"), folder = path.join(DIST, "Practice Labeling"), zip = path.join(DIST, "Practice Labeling.zip");
fs.rmSync(DIST, { recursive: true, force: true });
fs.mkdirSync(folder, { recursive: true });
fs.writeFileSync(path.join(folder, "Start Labeling.html"), html);
fs.writeFileSync(path.join(folder, "READ ME FIRST.txt"), read(HERE, "README.txt").replace(/\n/g, "\r\n"));
if (!process.argv.includes("--zip")) {
  console.log(`${folder} (${Math.round(fs.statSync(path.join(folder, "Start Labeling.html")).size / 1024)} KB page, ${data.problems.length} problems)`);
  process.exit(0);
}
// Windows' own tar (not Compress-Archive, whose backslashes break the folder on a Mac)
execFileSync(path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe"), ["-a", "-c", "-f", zip, "-C", DIST, "Practice Labeling"], { stdio: "inherit" });
console.log(`${zip} (${Math.round(fs.statSync(zip).size / 1024)} KB, ${data.problems.length} problems)`);
