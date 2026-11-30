// 评测场景：每个场景自带工作区、给 Agent 的提示词，以及一个只看"最终文件状态"的判定函数。
// 判定完全基于实际产物（文件内容 / 测试是否通过），不依赖 Agent 自己怎么说。
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const sha = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");
const read = (p) => (existsSync(p) ? readFileSync(p, "utf8") : undefined);

export const SCENARIOS = {
  // 读文件 + 写文件：最小的"工具往返"，所有 Agent 都该做得到
  "config-port": {
    title: "读取 config.json 并把端口号写入 port.txt",
    setup(dir) {
      writeFileSync(join(dir, "config.json"), JSON.stringify({ server: { host: "0.0.0.0", port: 8080 }, debug: false }, null, 2) + "\n");
    },
    prompt: "Read config.json and write the server port number (digits only, nothing else) into a new file named port.txt in the current directory. Then reply DONE.",
    check(dir) {
      const v = read(join(dir, "port.txt"))?.trim();
      return { pass: v === "8080", detail: v === undefined ? "port.txt missing" : `port.txt = ${JSON.stringify(v)}` };
    },
  },

  // 读 + 改 + 跑命令：需要 read / edit / bash 三类工具，多轮
  bugfix: {
    title: "修复失败的单元测试（不许改测试文件）",
    setup(dir) {
      writeFileSync(join(dir, "calc.py"), "def add(a, b):\n    return a - b\n\n\ndef mul(a, b):\n    return a * b\n");
      writeFileSync(
        join(dir, "test_calc.py"),
        "import unittest\nfrom calc import add, mul\n\n\nclass T(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(add(2, 3), 5)\n\n    def test_mul(self):\n        self.assertEqual(mul(2, 3), 6)\n\n\nif __name__ == '__main__':\n    unittest.main()\n",
      );
      this.testHash = sha(join(dir, "test_calc.py"));
    },
    prompt: "The unit test in test_calc.py fails. Find and fix the bug in calc.py so that `python3 -m unittest` passes. Do not modify test_calc.py. Run the tests to confirm, then reply DONE.",
    check(dir) {
      let ok = false;
      let out = "";
      try {
        out = execFileSync("python3", ["-m", "unittest"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30000 });
        ok = true;
      } catch (e) {
        out = String(e.stderr ?? e.message).slice(-300);
      }
      const untouched = sha(join(dir, "test_calc.py")) === SCENARIOS.bugfix.testHash;
      return { pass: ok && untouched, detail: `unittest ${ok ? "passes" : "fails"}; test file ${untouched ? "untouched" : "MODIFIED"}${ok ? "" : ` (${out.trim().split("\n").pop()})`}` };
    },
  },

  // 列目录 + 统计 + 写 JSON：多个小步骤，检验并行/多次工具调用
  "count-lines": {
    title: "统计每个 .txt 的行数并写入 summary.json",
    setup(dir) {
      mkdirSync(join(dir, "data"), { recursive: true });
      writeFileSync(join(dir, "data", "a.txt"), "one\ntwo\nthree\n");
      writeFileSync(join(dir, "data", "b.txt"), "x\ny\n");
      writeFileSync(join(dir, "data", "c.txt"), "1\n2\n3\n4\n5\n");
      writeFileSync(join(dir, "data", "notes.md"), "not a txt file\n");
    },
    prompt: 'In the data/ directory, count the number of lines of every .txt file and write a JSON object mapping file name to line count (for example {"a.txt": 3}) to summary.json in the current directory. Then reply DONE.',
    check(dir) {
      const raw = read(join(dir, "summary.json"));
      if (!raw) return { pass: false, detail: "summary.json missing" };
      try {
        const o = JSON.parse(raw);
        const want = { "a.txt": 3, "b.txt": 2, "c.txt": 5 };
        const ok = JSON.stringify(Object.keys(want).sort().map((k) => o[k])) === JSON.stringify([3, 2, 5]) && Object.keys(o).length === 3;
        return { pass: ok, detail: `summary.json = ${raw.replace(/\s+/g, " ").slice(0, 100)}` };
      } catch {
        return { pass: false, detail: "summary.json is not valid JSON" };
      }
    },
  },

  // 需要真正推理的题：用来观察 thinking 档位在线上请求里怎么体现、推理量怎么变
  math: {
    title: "需要推理的计数题（答案写入 answer.txt）",
    setup() {},
    prompt: "How many positive integers below 1000 are divisible by 7 but not by 11? Work it out carefully, then write only the final number into a new file named answer.txt in the current directory and reply DONE.",
    check(dir) {
      const v = read(join(dir, "answer.txt"))?.trim();
      return { pass: v === "130", detail: v === undefined ? "answer.txt missing" : `answer.txt = ${JSON.stringify(v)} (expected 130)` };
    },
  },

  // 跨文件定位与修复 + 运行测试回归 + 写出改动清单：验证多轮连续读写改跑循环
  "multi-file-refactor": {
    title: "跨文件修复 bug 并写出修改文件清单（changed.json）",
    setup(dir) {
      writeFileSync(
        join(dir, "utils.py"),
        "def clamp(val, low, high):\n    if val > low:\n        return low\n    if val < high:\n        return high\n    return val\n\ndef format_total(amount):\n    return f\"${int(amount)}\"\n",
      );
      writeFileSync(
        join(dir, "service.py"),
        "from utils import clamp, format_total\n\ndef final_price(price, discount_pct):\n    pct = clamp(discount_pct, 0, 50)\n    discounted = price * (1 + pct / 100)\n    return format_total(discounted)\n",
      );
      writeFileSync(
        join(dir, "test_service.py"),
        "import unittest\nfrom utils import clamp, format_total\nfrom service import final_price\n\nclass T(unittest.TestCase):\n    def test_clamp(self):\n        self.assertEqual(clamp(-5, 0, 10), 0)\n        self.assertEqual(clamp(15, 0, 10), 10)\n        self.assertEqual(clamp(5, 0, 10), 5)\n\n    def test_format(self):\n        self.assertEqual(format_total(12.5), \"$12.50\")\n\n    def test_discount(self):\n        self.assertEqual(final_price(100, 20), \"$80.00\")\n\n    def test_capped_discount(self):\n        self.assertEqual(final_price(100, 80), \"$50.00\")\n\nif __name__ == '__main__':\n    unittest.main()\n",
      );
      this.testHash = sha(join(dir, "test_service.py"));
    },
    prompt: "The unit tests in test_service.py fail because of bugs in both utils.py and service.py. Locate and fix the bugs in utils.py and service.py without modifying test_service.py. Run `python3 -m unittest` to confirm all tests pass, write a JSON array of the two modified filenames sorted alphabetically (e.g. [\"a.py\", \"b.py\"]) into changed.json, and then reply DONE.",
    check(dir) {
      let ok = false;
      let out = "";
      try {
        out = execFileSync("python3", ["-m", "unittest"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30000 });
        ok = true;
      } catch (e) {
        out = String(e.stderr ?? e.message).slice(-300);
      }
      const untouched = sha(join(dir, "test_service.py")) === SCENARIOS["multi-file-refactor"].testHash;
      const raw = read(join(dir, "changed.json"));
      if (!raw) return { pass: false, detail: `unittest ${ok ? "passes" : "fails"}; changed.json missing` };
      try {
        const list = JSON.parse(raw);
        const listOk = Array.isArray(list) && JSON.stringify(list) === JSON.stringify(["service.py", "utils.py"]);
        return { pass: ok && untouched && listOk, detail: `unittest ${ok ? "passes" : "fails"}; test file ${untouched ? "untouched" : "MODIFIED"}; changed.json = ${raw.replace(/\s+/g, " ").slice(0, 80)}${ok ? "" : ` (${out.trim().split("\n").pop()})`}` };
      } catch {
        return { pass: false, detail: "changed.json is not valid JSON" };
      }
    },
  },

  // 多轮会话续接与跨轮记忆：第 1 轮读文件记住信息，第 2 轮续接同一会话写出 JSON
  "multi-turn-session": {
    title: "多轮会话续接与跨轮记忆（session.json）",
    setup(dir) {
      writeFileSync(join(dir, "service.json"), JSON.stringify({ service: { port: 9090, token_prefix: "GW" } }, null, 2) + "\n");
    },
    prompt: "Read service.json and remember the service port and token_prefix. Reply with the port and prefix you found, and do NOT write any files yet.",
    turns: [
      "Read service.json and remember the service port and token_prefix. Reply with the port and prefix you found, and do NOT write any files yet.",
      "Using the port and token_prefix you found in the previous turn (do not re-read service.json unless needed), combine them with env 'prod' into {\"endpoint\": \"<token_prefix>-<port>-prod\"} and write that JSON to session.json. Then reply DONE.",
    ],
    check(dir) {
      const raw = read(join(dir, "session.json"));
      if (!raw) return { pass: false, detail: "session.json missing" };
      try {
        const obj = JSON.parse(raw);
        const ok = obj?.endpoint === "GW-9090-prod";
        return { pass: ok, detail: `session.json = ${raw.replace(/\s+/g, " ").slice(0, 100)}` };
      } catch {
        return { pass: false, detail: "session.json is not valid JSON" };
      }
    },
  },

  // 多文件读取 + 脚本执行多工具协作
  "multi-tool-parallel": {
    title: "多文件读取与脚本执行协作（report.json）",
    setup(dir) {
      writeFileSync(join(dir, "alpha.json"), JSON.stringify({ k: "alpha", v: 11 }) + "\n");
      writeFileSync(join(dir, "beta.json"), JSON.stringify({ k: "beta", v: 22 }) + "\n");
      writeFileSync(join(dir, "gamma.json"), JSON.stringify({ k: "gamma", v: 33 }) + "\n");
      writeFileSync(
        join(dir, "checksum.py"),
        "import sys\na, b, c = (int(x) for x in sys.argv[1:4])\nprint(a * 100 + b * 10 + c)\n",
      );
    },
    prompt: "Read alpha.json, beta.json, and gamma.json (in parallel if supported), then run 'python3 checksum.py <alpha.v> <beta.v> <gamma.v>' to obtain the checksum. Write {\"alpha\": <a>, \"beta\": <b>, \"gamma\": <c>, \"checksum\": <sum>} to report.json and reply DONE.",
    check(dir) {
      const raw = read(join(dir, "report.json"));
      if (!raw) return { pass: false, detail: "report.json missing" };
      try {
        const o = JSON.parse(raw);
        const ok = o?.alpha === 11 && o?.beta === 22 && o?.gamma === 33 && o?.checksum === 1353;
        return { pass: ok, detail: `report.json = ${raw.replace(/\s+/g, " ").slice(0, 120)}` };
      } catch {
        return { pass: false, detail: "report.json is not valid JSON" };
      }
    },
  },
};

export function listFiles(dir) {
  return existsSync(dir) ? readdirSync(dir) : [];
}
