import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { McpServerConfig, McpServerStatus } from '../../common/aircode-protocol';
import { ToolDefinition } from '../ai/provider';

interface McpJsonFile {
    mcpServers: Record<string, McpServerConfig>;
}

interface ConnectedServer {
    name: string;
    config: McpServerConfig;
    client?: {
        listTools: () => Promise<{ tools: Array<{ name: string; description?: string; inputSchema?: unknown }> }>;
        callTool: (req: { name: string; arguments: Record<string, unknown> }) => Promise<{ content?: unknown[] }>;
        close: () => Promise<void>;
    };
    status: 'connected' | 'disconnected' | 'error';
    error?: string;
    tools: Array<{ name: string; description: string; inputSchema?: Record<string, unknown> }>;
}

const dynamicImport = new Function('specifier', 'return import(specifier)') as (
    specifier: string
) => Promise<Record<string, unknown>>;

export class McpManager {
    private readonly configDir = path.join(os.homedir(), '.aircode');
    private readonly mcpFile = path.join(this.configDir, 'mcp.json');
    private servers = new Map<string, ConnectedServer>();
    private initialized = false;

    getConfigPath(): string {
        return this.mcpFile;
    }

    async ensureConfig(): Promise<McpJsonFile> {
        if (!fs.existsSync(this.mcpFile)) {
            await fs.promises.mkdir(this.configDir, { recursive: true });
            const initial: McpJsonFile = { mcpServers: {} };
            await fs.promises.writeFile(this.mcpFile, JSON.stringify(initial, null, 2), 'utf-8');
            return initial;
        }
        try {
            const raw = await fs.promises.readFile(this.mcpFile, 'utf-8');
            const parsed = JSON.parse(raw) as Partial<McpJsonFile>;
            return { mcpServers: parsed.mcpServers || {} };
        } catch {
            return { mcpServers: {} };
        }
    }

    async saveConfig(data: McpJsonFile): Promise<void> {
        await fs.promises.mkdir(this.configDir, { recursive: true });
        await fs.promises.writeFile(this.mcpFile, JSON.stringify(data, null, 2), 'utf-8');
    }

    async connectAll(): Promise<McpServerStatus[]> {
        await this.disposeAll();
        const cfg = await this.ensureConfig();
        const entries = Object.entries(cfg.mcpServers);
        for (const [name, serverCfg] of entries) {
            await this.connectOne(name, serverCfg);
        }
        this.initialized = true;
        return this.getStatusList();
    }

    async listServers(): Promise<McpServerStatus[]> {
        if (!this.initialized) {
            return this.connectAll();
        }
        return this.getStatusList();
    }

    async addServer(name: string, config: McpServerConfig): Promise<McpServerStatus[]> {
        const cfg = await this.ensureConfig();
        cfg.mcpServers[name] = config;
        await this.saveConfig(cfg);
        return this.connectAll();
    }

    async toggleServer(name: string, enabled: boolean): Promise<McpServerStatus[]> {
        const cfg = await this.ensureConfig();
        if (cfg.mcpServers[name]) {
            cfg.mcpServers[name].disabled = !enabled;
            await this.saveConfig(cfg);
        }
        return this.connectAll();
    }

    async disposeAll(): Promise<void> {
        for (const srv of this.servers.values()) {
            await srv.client?.close().catch(() => undefined);
        }
        this.servers.clear();
    }

    getToolDefinitions(): ToolDefinition[] {
        const defs: ToolDefinition[] = [];
        for (const srv of this.servers.values()) {
            if (srv.status !== 'connected') {
                continue;
            }
            for (const tool of srv.tools) {
                const safeName = `mcp_${srv.name}_${tool.name}`.replace(/[^a-zA-Z0-9_]/g, '_');
                const schema = (tool.inputSchema || {}) as {
                    properties?: Record<string, { type: string; description: string }>;
                    required?: string[];
                };
                defs.push({
                    name: safeName,
                    description: `[MCP: ${srv.name}] ${tool.description || tool.name}`,
                    parameters: {
                        type: 'object',
                        properties: schema.properties || {},
                        required: schema.required || [],
                    },
                });
            }
        }
        return defs;
    }

    async callMcpTool(
        prefixedName: string,
        args: Record<string, unknown>
    ): Promise<{ ok: boolean; output: string; summary: string } | undefined> {
        for (const srv of this.servers.values()) {
            if (srv.status !== 'connected' || !srv.client) {
                continue;
            }
            for (const tool of srv.tools) {
                const safeName = `mcp_${srv.name}_${tool.name}`.replace(/[^a-zA-Z0-9_]/g, '_');
                if (safeName === prefixedName) {
                    try {
                        const result = await srv.client.callTool({ name: tool.name, arguments: args });
                        const text = JSON.stringify(result.content ?? result, null, 2);
                        return {
                            ok: true,
                            output: text.slice(0, 12000),
                            summary: `MCP ${srv.name}.${tool.name}`,
                        };
                    } catch (err) {
                        const msg = err instanceof Error ? err.message : String(err);
                        return {
                            ok: false,
                            output: `MCP tool error: ${msg}`,
                            summary: `MCP failed: ${srv.name}.${tool.name}`,
                        };
                    }
                }
            }
        }
        return undefined;
    }

    private async connectOne(name: string, config: McpServerConfig): Promise<void> {
        if (config.disabled) {
            this.servers.set(name, { name, config, status: 'disconnected', tools: [] });
            return;
        }
        try {
            const { Client } = (await dynamicImport('@modelcontextprotocol/sdk/client/index.js')) as {
                Client: new (info: { name: string; version: string }) => ConnectedServer['client'] & {
                    connect: (transport: unknown) => Promise<void>;
                };
            };

            const client = new Client({ name: 'AirCode', version: '12.6.1' });

            if (config.command) {
                const { StdioClientTransport } = (await dynamicImport(
                    '@modelcontextprotocol/sdk/client/stdio.js'
                )) as {
                    StdioClientTransport: new (opts: {
                        command: string;
                        args?: string[];
                        env?: Record<string, string>;
                    }) => unknown;
                };
                const transport = new StdioClientTransport({
                    command: config.command,
                    args: config.args || [],
                    env: config.env,
                });
                await client.connect(transport);
            } else if (config.url) {
                const { SSEClientTransport } = (await dynamicImport(
                    '@modelcontextprotocol/sdk/client/sse.js'
                )) as {
                    SSEClientTransport: new (url: URL) => unknown;
                };
                const transport = new SSEClientTransport(new URL(config.url));
                await client.connect(transport);
            } else {
                throw new Error('MCP server config requires either "command" or "url".');
            }

            const listed = await client.listTools();
            const tools = (listed.tools || []).map(t => ({
                name: t.name,
                description: t.description || '',
                inputSchema: (t.inputSchema || {}) as Record<string, unknown>,
            }));

            this.servers.set(name, { name, config, client, status: 'connected', tools });
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.servers.set(name, { name, config, status: 'error', error: msg, tools: [] });
        }
    }

    private getStatusList(): McpServerStatus[] {
        return Array.from(this.servers.values()).map(s => ({
            name: s.name,
            transport: s.config.url ? 'sse' : 'stdio',
            target: s.config.url || [s.config.command, ...(s.config.args || [])].join(' '),
            status: s.status,
            disabled: Boolean(s.config.disabled),
            error: s.error,
            tools: s.tools.map(t => ({ name: t.name, description: t.description })),
        }));
    }
}
