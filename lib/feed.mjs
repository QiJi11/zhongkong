import path from 'node:path';

export function firstLine(value, limit) {
  if (typeof value !== 'string') return '';
  const line = value.trim().split(/[\r\n]/, 1)[0];
  return limit === undefined ? line : [...line].slice(0, limit).join('');
}

export function resultSummary(result) {
  if (typeof result !== 'string') return '';
  for (const raw of result.split(/\r\n|[\r\n]/)) {
    const line = raw.trim().replace(/^(?:>\s*)+/, '');
    if (!line || line.startsWith('#') || /^(?:`{3,}|~{3,})/.test(line)) continue;
    if (/^(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,}|={3,})$/.test(line)) continue;
    // 先取出行内代码原文，保留文件名、通配符和算式里的标点。
    const text = line
      .replace(/^(?:[-+*]|\d+[.)])\s+/, '')
      .replace(/(`+)(.*?)\1|\*\*|__|~~|`|\*(\S(?:.*?\S)?)\*/g, (_, ticks, code, emphasis) => code ?? emphasis ?? '')
      .trim();
    if (text) return firstLine(text, 120);
  }
  return '';
}

export function parseReview(raw) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  const issues = (list) => Array.isArray(list) && list.every((x) => x && typeof x === 'object');
  if (typeof data?.summary !== 'string' || !issues(data.must_fix) || !issues(data.suggestions)) return null;
  return { data, mustFix: data.must_fix.length, suggestions: data.suggestions.length };
}

export function describeToolUse(tool) {
  const name = firstLine(tool?.name);
  const input = tool?.input;
  switch (name) {
    case 'Bash':
      return firstLine(input?.description) || firstLine(input?.command, 60) || '运行命令';
    case 'Edit':
    case 'Write':
    case 'MultiEdit':
    case 'NotebookEdit':
    case 'Read': {
      const file = path.basename(firstLine(input?.file_path) || firstLine(input?.notebook_path));
      const verb = name === 'Read' ? '看' : '改';
      return file ? `${verb} ${file}` : verb + '文件';
    }
    case 'Grep':
    case 'Glob': {
      const pattern = firstLine(input?.pattern);
      return pattern ? `搜 ${pattern}` : '搜索';
    }
    case 'Agent':
    case 'Task': {
      const description = firstLine(input?.description);
      return description ? `派子任务：${description}` : '派子任务';
    }
    case 'WebSearch':
    case 'WebFetch':
      return '查网页';
    case 'Skill':
      return firstLine(input?.skill) ? `用技能 ${firstLine(input.skill)}` : '用技能';
    case 'ToolSearch':
      return '找工具';
    case 'TodoWrite':
      return '更新计划';
    default:
      return name ? mcpAction(name) : null;
  }
}

export function latestMainAction(transcript) {
  const lines = transcript.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].trim()) continue;
    let record;
    try {
      record = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (record?.type !== 'assistant' || record.isSidechain) continue;
    const blocks = record.message?.content;
    if (!Array.isArray(blocks)) return null;
    const tool = blocks.findLast((b) => b?.type === 'tool_use');
    const text = describeToolUse(tool);
    const t = new Date(record.timestamp ?? NaN).getTime();
    return text && Number.isFinite(t) ? { text, t } : null;
  }
  return null;
}

export function projectFeed(events, project, requestedLimit) {
  const requested = Number(requestedLimit === '' ? 300 : requestedLimit ?? 300);
  const limit = Number.isFinite(requested) ? Math.max(0, Math.min(1000, Math.trunc(requested))) : 300;
  if (!limit) return [];
  return events.filter((e) => e.project === project).sort((a, b) => a.t - b.t).slice(-limit);
}

// 外接工具（名字是 mcp__服务__工具）：说人话，不露出工具的英文名
function mcpAction(name) {
  if (!name.startsWith('mcp__')) return `用 ${name}`;
  const n = name.toLowerCase();
  if (n.includes('browser') || n.includes('chrome')) return '用浏览器查看页面';
  if (n.includes('computer-use') || n.includes('computer_use')) return '操作电脑上的软件';
  if (n.includes('update_plan')) return '更新计划';
  if (n.includes('artifact')) return '整理要给你看的页面';
  return '用外接工具';
}
