/**
 * ShadowStore 规则集自动化构建引擎
 * Git Trees truncated 熔断、从 SynlenceRule 索引提取服务与元数据、原子写盘
 * 规则来源：SynlenceLab/SynlenceRule（main 分支）
 */
const fs = require('fs');
const path = require('path');
const { loadRemoteIcons, getMatchedIcon } = require('./build-icons');

const REPO_OWNER = 'SynlenceLab';
const REPO_NAME = 'SynlenceRule';
const REPO_BRANCH = 'main';
const RAW_PREFIX = `https://raw.githubusercontent.com/${REPO_OWNER}/${REPO_NAME}/${REPO_BRANCH}/Rules/Shadowrocket`;
const META_URL = `https://raw.githubusercontent.com/${REPO_OWNER}/${REPO_NAME}/${REPO_BRANCH}/tools/meta.json`;
const BATCH_SIZE = 15;
const MAX_RETRIES = 2;

async function fetchWithRetry(url, options = {}, retries = MAX_RETRIES) {
  let lastRes = null;
  for (let i = 0; i <= retries; i++) {
    try {
      const headers = { ...options.headers };
      if (process.env.GITHUB_TOKEN && url.includes('api.github.com')) {
        headers['Authorization'] = `Bearer ${process.env.GITHUB_TOKEN}`;
        headers['User-Agent'] = 'ShadowStore-Rules-Builder';
      }
      const res = await fetch(url, {
        ...options,
        headers,
        signal: options.signal || AbortSignal.timeout(15000)
      });
      if (res.ok || res.status === 404) return res;
      lastRes = res;
      if (i === retries) break;
      let waitMs = 600 * Math.pow(2, i) + Math.random() * 400;
      if (res.status === 403 || res.status === 429) {
        const retryAfter = Number(res.headers.get('retry-after'));
        const resetAt = Number(res.headers.get('x-ratelimit-reset'));
        if (retryAfter > 0) waitMs = retryAfter * 1000;
        else if (resetAt > 0) waitMs = Math.max(waitMs, resetAt * 1000 - Date.now());
        waitMs = Math.min(waitMs, 120000);
      }
      console.warn(`⚠️ 请求失败 HTTP ${res.status}，${Math.round(waitMs / 1000)} 秒后重试 (${i + 1}/${retries}): ${url}`);
      await new Promise(r => setTimeout(r, waitMs));
    } catch (e) {
      if (i === retries) {
        console.error(`::error::请求异常（已重试 ${retries} 次）: ${url} — ${e.message}`);
        throw e;
      }
      await new Promise(r => setTimeout(r, 600 * Math.pow(2, i) + Math.random() * 400));
    }
  }
  if (lastRes) {
    const body = await lastRes.clone().text().catch(() => '');
    console.error(`::error::请求失败 HTTP ${lastRes.status}（已重试 ${retries} 次）: ${url} — ${body.slice(0, 300)}`);
  }
  return lastRes;
}

// 服务元数据：小写服务名 -> { chinese_name, icon_url }，源自 SynlenceRule tools/meta.json
let metaMap = {};

async function loadMeta() {
  const res = await fetchWithRetry(META_URL);
  if (!res || !res.ok) {
    console.warn('⚠️ 元数据拉取失败，中文名与图标将回退到默认逻辑');
    metaMap = {};
    return;
  }
  const data = await res.json();
  metaMap = data || {};
  console.log(`📖 元数据已加载：${Object.keys(metaMap).length} 个服务`);
}

/**
 * 根据规则 ID 和标题匹配图标
 * 优先使用规则目录名，匹配不到再使用 README 标题
 */
function resolveRuleIcon(id, title) {
  const candidates = [];
  if (id && String(id).trim()) {
    candidates.push(String(id).trim());
  }
  if (
    title &&
    String(title).trim() &&
    String(title).trim() !== String(id || '').trim()
  ) {
    candidates.push(String(title).trim());
  }
  for (const candidate of candidates) {
    const icon = getMatchedIcon(candidate);
    if (icon) {
      return { iconKey: candidate, icon };
    }
  }
  return { iconKey: candidates[0] || String(title || '').trim() || '', icon: '' };
}

/**
 * 获取规则服务列表（Shadowrocket 主 .list 文件，排除 _Resolve 变体）
 * 核心优化：增加针对 GitHub Git Trees API 的 truncated 校验
 */
async function getRulePaths() {
  const treeUrl = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/git/trees/${REPO_BRANCH}?recursive=1`;
  const res = await fetchWithRetry(treeUrl);
  if (!res || !res.ok) throw new Error(`无法获取目录树: HTTP ${res?.status}`);
  const data = await res.json();
  // 关键改进 ①：截断校验，绝不使用不完整的残缺目录树
  if (data?.truncated) {
    throw new Error('❌ 来源熔断：Git Trees API 返回 truncated: true，目录树被截断，拒绝生成规则数据！');
  }
  if (!Array.isArray(data?.tree)) {
    throw new Error('❌ 来源熔断：Git Trees API 返回的数据结构异常！');
  }
  return data.tree
    .filter(
      item =>
        item.type === 'blob' &&
        item.path.startsWith('Rules/Shadowrocket/') &&
        item.path.endsWith('.list') &&
        !item.path.endsWith('_Resolve.list')
    )
    .map(item => item.path);
}

/**
 * 由服务 .list 路径构建规则条目
 * 标题与图标优先取 SynlenceRule 元数据（tools/meta.json），缺失时回退到服务名与统一图标库；
 * 规则直链直接由服务名拼接，不再逐条拉取 README 解析
 */
function parseRule(listPath) {
  const dirName = listPath.split('/')[2];
  const meta = metaMap[dirName.toLowerCase()] || {};
  const title = meta.chinese_name || dirName;
  const suggestion = `- ${dirName}.list 单独使用。`;
  const mainRuleUrl = `${RAW_PREFIX}/${dirName}/${dirName}.list`;
  const buttons = [
    { label: '复制规则集', url: mainRuleUrl }
  ];

  // 图标：元数据 icon_url 优先，匹配不到再用统一图标库
  const resolvedIcon = resolveRuleIcon(dirName, title);
  const icon = meta.icon_url || resolvedIcon.icon || '';

  return {
    id: dirName,
    title,
    iconKey: resolvedIcon.iconKey || dirName,
    suggestion,
    icon,
    isCombined: false,
    buttons
  };
}

async function main() {
  console.log('🚀 开始获取 SynlenceRule 规则列表...');
  const paths = await getRulePaths();
  console.log(`📦 共发现 ${paths.length} 个规则，开始构建...`);

  // 加载统一图标库与 SynlenceRule 元数据
  await loadRemoteIcons();
  await loadMeta();

  const results = [];
  for (let i = 0; i < paths.length; i += BATCH_SIZE) {
    const batch = paths.slice(i, i + BATCH_SIZE);
    const batchData = batch.map(p => parseRule(p));
    results.push(...batchData.filter(Boolean));
    process.stdout.write(`\r⏳ 进度: ${Math.min(i + BATCH_SIZE, paths.length)} / ${paths.length}`);
  }

  console.log('\n✅ 规则详情解析完成！');

  const outputPath = path.resolve(__dirname, 'rules.json');
  const tempPath = `${outputPath}.tmp`;

  // 质量与数量熔断检查
  if (results.length < 50) {
    throw new Error(`❌ 数量熔断：提取的规则总数 (${results.length}) 严重偏低，拒绝写入！`);
  }

  if (fs.existsSync(outputPath)) {
    try {
      const oldData = JSON.parse(fs.readFileSync(outputPath, 'utf-8'));
      if (Array.isArray(oldData) && results.length < oldData.length * 0.7) {
        throw new Error(`❌ 波动熔断：本次解析数量 (${results.length}) 远低于旧数据基准 (${oldData.length})！`);
      }
    } catch (e) {
      if (e.message.includes('波动熔断')) throw e;
    }
  }

  // 原子化写盘
  fs.writeFileSync(tempPath, JSON.stringify(results, null, 2), 'utf-8');
  const verify = JSON.parse(fs.readFileSync(tempPath, 'utf-8'));
  if (verify.length !== results.length) {
    if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    throw new Error('❌ 校验失败：临时文件数据条目不一致！');
  }

  fs.renameSync(tempPath, outputPath);
  console.log(`🎉 rules.json 构建成功！共输出 ${results.length} 条规则。\n`);
}

main().catch(err => {
  console.error('\n❌ rules 构建失败:', err.message);
  const tempPath = path.resolve(__dirname, 'rules.json.tmp');
  if (fs.existsSync(tempPath)) {
    try {
      fs.unlinkSync(tempPath);
    } catch (e) {}
  }
  process.exit(1);
});
