import path from "node:path";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";

//#region 荤场章施工图闸门
/**
 * 作用：拦住「该走推演却直接写」这件事本身。
 *
 * 判据来自书目录下的 .hermes/荤场章.json（章号数组），不猜正文关键词。
 * 章号在清单里 → 必须存在一份带 plan_hash 的施工图，否则拒绝写入正文。
 * 章号不在清单里 → 完全放行，普通章（打脸 / 日常 / 过渡）不受任何影响。
 *
 * 只拦 write / edit 目标落在 正文/ 目录且文件名含「第N章」的写入。
 */
const name = "writerx-scene-gate";
const inject = ["tools"];

/** 取 write/edit 的目标文件绝对路径。 */
function targetFile(exec) {
	if (!exec.arguments || typeof exec.arguments !== "object") return void 0;
	const file = exec.arguments.file_path;
	if (typeof file !== "string" || file.trim() === "") return void 0;
	return path.resolve(exec.agent?.session.header.cwd ?? process.cwd(), file);
}

/** 从文件名里取章号：第012章_标题.md → 12。取不到返回 undefined。 */
function chapterNo(file) {
	const base = path.basename(file);
	const m = /第\s*0*(\d+)\s*章/.exec(base);
	if (m === null) return void 0;
	const n = Number(m[1]);
	return Number.isFinite(n) && n > 0 ? n : void 0;
}

/** 读 JSON，坏了就当没有。 */
function readJson(file) {
	try {
		return JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return void 0;
	}
}

/** 读文本，坏了返回空串。 */
function readText(file) {
	try {
		return readFileSync(file, "utf8");
	} catch {
		return "";
	}
}

/** 记一条调用记录，出问题时可回溯「闸门到底有没有在跑」。 */
function logRun(cwd, entry) {
	try {
		const dir = path.join(cwd, ".hermes", "日志");
		mkdirSync(dir, { recursive: true });
		appendFileSync(
			path.join(dir, "闸门.jsonl"),
			JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n",
			"utf8"
		);
	} catch {
		/* 日志失败不影响主流程 */
	}
}

/** 荤场章清单：.hermes/荤场章.json 的 chapters 数组。 */
function prohibitedChapters(cwd) {
	const cfg = readJson(path.join(cwd, ".hermes", "荤场章.json"));
	const list = Array.isArray(cfg?.chapters) ? cfg.chapters : [];
	return new Set(list.map(Number).filter((n) => Number.isFinite(n)));
}

/** 本章施工图的候选位置。 */
function blueprintCandidates(cwd, ch) {
	return [
		path.join(cwd, ".hermes", "施工图", `第${ch}章.md`),
		path.join(cwd, ".hermes", "施工图", `第${ch}章.json`),
		path.join(cwd, "推演", `第${ch}章.施工图.md`),
		path.join(cwd, "推演", `第${ch}章.施工图.json`)
	];
}

/**
 * 找一份算数的施工图：文件存在，且带推演凭证（plan_hash 或 fingerprint）。
 * 空壳文件不算数——必须真是推演出来的。
 */
function findBlueprint(cwd, ch) {
	for (const file of blueprintCandidates(cwd, ch)) {
		if (!existsSync(file)) continue;
		const text = readText(file);
		if (text.trim() === "") continue;
		if (/(plan_hash|fingerprint)\s*["']?\s*[:=]/i.test(text)) return file;
	}
	return void 0;
}

function apply(ctx) {
	ctx.on("tools/pre-execute", async (exec, next) => {
		if (exec.name !== "write" && exec.name !== "edit") return next();
		const file = targetFile(exec);
		if (file === void 0) return next();
		const normalized = file.replaceAll("\\", "/");
		if (!normalized.includes("/正文/")) return next();
		const ch = chapterNo(file);
		if (ch === void 0) return next();
		const cwd = exec.agent?.session.header.cwd ?? process.cwd();
		const marked = prohibitedChapters(cwd);
		if (!marked.has(ch)) {
			logRun(cwd, { ch, file: path.basename(file), result: "放行-普通章" });
			return next();
		}
		const blueprint = findBlueprint(cwd, ch);
		if (blueprint !== void 0) {
			logRun(cwd, {
				ch,
				file: path.basename(file),
				result: "放行-有施工图",
				blueprint: path.basename(blueprint)
			});
			return next();
		}
		logRun(cwd, { ch, file: path.basename(file), result: "拒绝-无施工图" });
		return {
			kind: "deny",
			reason: `已拒绝：第${ch}章被标记为荤场章（书目录 .hermes/荤场章.json），但本章还没有施工图，不能直接写。\n请先调 scene9136_plan 取本章的结构（七轴条件：time/crowd/exp/dark/pain/partner/era + 场景事实），把返回内容原样保存到 .hermes/施工图/第${ch}章.md，其中必须保留 plan_hash 或 fingerprint 这一行。保存后重试写正文即放行。\n这张图就是骨骼，正文是血肉——不跑计算器就直接写，等于又回到「模型自己想怎么写就怎么写」。`
		};
	});
}
//#endregion

export { apply, inject, name };
