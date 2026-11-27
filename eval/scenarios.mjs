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
};

export function listFiles(dir) {
  return existsSync(dir) ? readdirSync(dir) : [];
}
