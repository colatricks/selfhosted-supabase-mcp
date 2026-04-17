import { z } from 'zod';
import { handleSqlResponse, executeSqlWithFallback } from './utils.js';
import type { ToolContext } from './types.js';
import * as fs from 'node:fs';
import * as path from 'node:path';

// Schema for edge function output
const EdgeFunctionSchema = z.object({
    id: z.string(),
    name: z.string(),
    slug: z.string(),
    status: z.string().nullable(),
    version: z.number().nullable(),
    created_at: z.string().nullable(),
    updated_at: z.string().nullable(),
});
const ListEdgeFunctionsOutputSchema = z.array(EdgeFunctionSchema);
type ListEdgeFunctionsOutput = z.infer<typeof ListEdgeFunctionsOutputSchema>;

// Input schema (none needed)
const ListEdgeFunctionsInputSchema = z.object({});
type ListEdgeFunctionsInput = z.infer<typeof ListEdgeFunctionsInputSchema>;

// Static JSON Schema for MCP capabilities
const mcpInputSchema = {
    type: 'object',
    properties: {},
    required: [],
};

/**
 * Discover edge functions from the self-hosted functions directory.
 *
 * On self-hosted Supabase the edge-runtime discovers functions from the
 * filesystem (volumes/functions/<slug>/index.ts).  Studio uses the same
 * mounted directory.  When the DB table doesn't exist we replicate that
 * behaviour here.
 */
function discoverFunctionsFromDir(dir: string, log: ToolContext['log']): ListEdgeFunctionsOutput {
    if (!fs.existsSync(dir)) {
        log(`Edge functions directory not found: ${dir}`, 'warn');
        return [];
    }

    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const functions: ListEdgeFunctionsOutput = [];

    for (const entry of entries) {
        if (!entry.isDirectory()) continue;

        // A valid edge function directory must contain an index.ts (or index.js)
        const indexTs = path.join(dir, entry.name, 'index.ts');
        const indexJs = path.join(dir, entry.name, 'index.js');
        const hasEntry = fs.existsSync(indexTs) || fs.existsSync(indexJs);
        if (!hasEntry) continue;

        // Use the entrypoint that exists for stat info
        const entryPath = fs.existsSync(indexTs) ? indexTs : indexJs;
        let stat: fs.Stats | undefined;
        try {
            stat = fs.statSync(entryPath);
        } catch {
            // If we can't stat, still include it with null timestamps
        }

        functions.push({
            // Generate a deterministic ID from the slug so repeated calls
            // return the same value (no real UUID on the filesystem).
            id: `fs-${entry.name}`,
            name: entry.name,
            slug: entry.name,
            status: 'ACTIVE',
            version: 1,
            created_at: stat?.birthtime?.toISOString() ?? null,
            updated_at: stat?.mtime?.toISOString() ?? null,
        });
    }

    functions.sort((a, b) => a.name.localeCompare(b.name));
    return functions;
}

// Tool definition
export const listEdgeFunctionsTool = {
    name: 'list_edge_functions',
    description: 'Lists all deployed Supabase Edge Functions. On self-hosted instances without the supabase_functions.functions table, discovers functions from the edge functions directory (set via EDGE_FUNCTIONS_DIR or --edge-functions-dir).',
    inputSchema: ListEdgeFunctionsInputSchema,
    mcpInputSchema: mcpInputSchema,
    outputSchema: ListEdgeFunctionsOutputSchema,
    execute: async (input: ListEdgeFunctionsInput, context: ToolContext): Promise<ListEdgeFunctionsOutput> => {
        const client = context.selfhostedClient;

        // First check if supabase_functions schema exists
        const checkSchemaSql = `
            SELECT EXISTS (
                SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = 'supabase_functions'
            ) AS exists
        `;

        const schemaCheckResult = await executeSqlWithFallback(client, checkSchemaSql, true);

        let hasDbTable = false;

        if (Array.isArray(schemaCheckResult) && schemaCheckResult.length > 0) {
            const schemaExists = schemaCheckResult[0]?.exists;
            if (schemaExists) {
                // Check if the functions table exists
                const checkTableSql = `
                    SELECT EXISTS (
                        SELECT 1 FROM pg_catalog.pg_tables
                        WHERE schemaname = 'supabase_functions' AND tablename = 'functions'
                    ) AS exists
                `;
                const tableCheckResult = await executeSqlWithFallback(client, checkTableSql, true);
                if (Array.isArray(tableCheckResult) && tableCheckResult.length > 0) {
                    hasDbTable = !!tableCheckResult[0]?.exists;
                }
            }
        }

        // If DB table exists (managed Supabase or custom setup), use it
        if (hasDbTable) {
            const listEdgeFunctionsSql = `
                SELECT
                    id,
                    name,
                    slug,
                    status,
                    version,
                    created_at::text,
                    updated_at::text
                FROM supabase_functions.functions
                ORDER BY name
            `;
            const result = await executeSqlWithFallback(client, listEdgeFunctionsSql, true);
            return handleSqlResponse(result, ListEdgeFunctionsOutputSchema);
        }

        // Fallback: discover from filesystem (self-hosted)
        if (context.edgeFunctionsDir) {
            context.log(
                'supabase_functions.functions table not found — falling back to filesystem discovery',
                'info',
            );
            return discoverFunctionsFromDir(context.edgeFunctionsDir, context.log);
        }

        context.log(
            'supabase_functions.functions table not found and EDGE_FUNCTIONS_DIR not set. ' +
            'Set --edge-functions-dir or EDGE_FUNCTIONS_DIR to enable filesystem-based edge function discovery on self-hosted instances.',
            'warn',
        );
        return [];
    },
};
