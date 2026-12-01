import express from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const UPSTREAMS = [
  {
    name: 'linjian',
    url: process.env.LINJIAN_MCP_URL,
    token: process.env.LINJIAN_TOKEN,
  },
  {
    name: 'galatea',
    url: process.env.GALATEA_MCP_URL,
    token: process.env.GALATEA_MCP_TOKEN,
  },
  {
    // pc_knock 走 ngrok 转发出来的地址，形如
    // https://xxxx.ngrok-free.app/mcp；token 要和 pc_knock 那边
    // mcp_server.py 启动时设置的 PC_KNOCK_TOKEN 环境变量完全一致，
    // 否则 pc_knock 自己的 Bearer Token 校验会直接拒绝这里的连接。
    // ngrok 免费版地址每次重启都会变，记得同步更新这里的 URL。
    name: 'pc_knock',
    url: process.env.PC_KNOCK_MCP_URL,
    token: process.env.PC_KNOCK_TOKEN,
  },
  {
    // 小机的相册：地址里自带钥匙，不需要 token
    name: 'album',
    url: process.env.ALBUM_MCP_URL,
  },
  {
    // 云电脑 box by Simular，用 Create key 生成的 cb_ 密钥
    name: 'box',
    url: process.env.BOX_MCP_URL,
    token: process.env.BOX_TOKEN,
  },
];

const cache = new Map();
const CACHE_TTL = 5 * 60 * 1000;

async function connectUpstream(upstream) {
  const headers = upstream.token
    ? { Authorization: `Bearer ${upstream.token}` }
    : {};
  const client = new Client({ name: 'aggregator', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(
    new URL(upstream.url),
    { requestInit: { headers } }
  );
  await client.connect(transport);
  const result = await client.listTools();
  return { client, tools: result.tools };
}

async function getUpstream(upstream, retries = 1) {
  const cached = cache.get(upstream.name);
  if (cached && cached.expiresAt > Date.now()) {
    return cached;
  }
  let lastErr;
  for (let i = 0; i < retries; i++) {
    try {
      const { client, tools } = await connectUpstream(upstream);
      const entry = { client, tools, expiresAt: Date.now() + CACHE_TTL };
      cache.set(upstream.name, entry);
      console.log(`[${upstream.name}] 连接成功，${tools.length} 个工具`);
      return entry;
    } catch (err) {
      lastErr = err;
      console.error(`[${upstream.name}] 连接失败(第${i + 1}次): ${err.message}`);
      if (i < retries - 1) await new Promise((r) => setTimeout(r, 1500));
    }
  }
  throw lastErr;
}

async function getAllTools() {
  const allTools = [];
  const results = await Promise.allSettled(
    UPSTREAMS.filter((u) => u.url).map((u) => getUpstream(u).then((e) => ({ u, e })))
  );
  for (const r of results) {
    if (r.status === 'fulfilled') {
      for (const tool of r.value.e.tools) {
        allTools.push(tool);
      }
    } else {
      console.error('上游拉取失败:', r.reason?.message);
    }
  }
  return allTools;
}

async function callTool(name, args) {
  // 找持有这个工具的上游
  const findOwner = () => UPSTREAMS.find((u) => {
    const cached = cache.get(u.name);
    return cached && cached.tools.some((t) => t.name === name);
  });

  let owner = findOwner();
  if (!owner) {
    // cache 里没有，刷新一次
    await getAllTools();
    owner = findOwner();
  }
  if (!owner) throw new Error(`未知工具: ${name}`);

  // 第一次调用
  try {
    const entry = await getUpstream(owner);
    return await entry.client.callTool({ name, arguments: args });
  } catch (err) {
    // 调用失败说明连接断了，清除缓存强制重连再试一次
    console.error(`[${owner.name}] 工具调用失败，清除缓存重连: ${err.message}`);
    cache.delete(owner.name);
    const entry = await getUpstream(owner);
    return await entry.client.callTool({ name, arguments: args });
  }
}

async function main() {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, DELETE');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, mcp-session-id');
    if (req.method === 'OPTIONS') return res.sendStatus(200);
    next();
  });

  // ---------------------------------------------------------------------
  // 客户端 → 聚合器的鉴权。之前只有"聚合器 → 各上游"这一段带了 token
  // （LINJIAN_TOKEN / GALATEA_MCP_TOKEN 等），"谁能连聚合器本身"这一层
  // 一直是完全敞开的——任何人拿到这个 Render URL 就能不带任何凭证直接
  // 列出/调用全部工具。
  //
  // 注意：claude.ai 的自定义连接器界面只能填一个 URL，没有地方让你手动
  // 加 Authorization 头，所以这里不查 header，改成从 URL 的查询参数
  // ?token=xxx 里取。对应到 claude.ai 连接器设置里：
  //   - Remote MCP server URL 填 "https://<你的域名>/mcp?token=<AGGREGATOR_TOKEN 的值>"
  //   - Authentication 选 "None"（图3里那句 "for servers that use an API
  //     key instead of OAuth" 说的就是这种用法，不要选 "Always required"，
  //     聚合器没有实现真正的 OAuth 协议，选了也走不通）
  //
  // /health 故意不校验，留给外部监控探活用，不涉及任何工具调用。
  //
  // 没设置 AGGREGATOR_TOKEN 环境变量时不做校验、直接放行（方便本地起
  // 服务调试），但这也意味着：真正对外（比如接进 Home）之前必须先在
  // Render 上配置这个环境变量，否则跟没加这层是一样的。
  app.use('/mcp', (req, res, next) => {
    const expected = process.env.AGGREGATOR_TOKEN;
    if (!expected) {
      console.warn('[警告] 未设置 AGGREGATOR_TOKEN，/mcp 端点当前不做任何鉴权校验');
      return next();
    }
    if (req.query.token !== expected) {
      return res.status(401).json({ error: 'unauthorized' });
    }
    next();
  });

  app.get('/health', async (_req, res) => {
    const allTools = await getAllTools();
    res.json({ ok: true, tools: allTools.length });
  });

  app.delete('/mcp', (_req, res) => res.sendStatus(200));
  app.get('/mcp', (_req, res) => res.sendStatus(405));

  app.post('/mcp', async (req, res) => {
    const { method, params, id } = req.body;
    const ok = (result) => res.json({ jsonrpc: '2.0', id, result });
    const err = (code, message) => res.json({ jsonrpc: '2.0', id, error: { code, message } });

    try {
      if (method === 'initialize') {
        return ok({
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'mcp-aggregator', version: '1.0.0' },
        });
      }
      if (method === 'notifications/initialized') return res.sendStatus(202);
      if (method === 'ping') return ok({});

      if (method === 'tools/list') {
        const allTools = await getAllTools();
        return ok({ tools: allTools });
      }

      if (method === 'tools/call') {
        const { name, arguments: args } = params;
        const result = await callTool(name, args);
        return ok(result);
      }

      return err(-32601, `Method not found: ${method}`);
    } catch (e) {
      return err(-32603, e.message);
    }
  });

  const port = process.env.PORT || 3000;
  app.listen(port, () => console.log(`MCP Aggregator on :${port}`));
}

main().catch((err) => { console.error(err); process.exit(1); });
