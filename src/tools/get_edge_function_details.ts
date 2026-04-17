import { z } from 'zod';
import { handleSqlResponse, executeSqlWithFallback } from './utils.js';
import type { ToolContext } from './types.js';
import * as fs from 'node:fs';
import * as path from 'node:path';

// Schema for edge function details output
const EdgeFunctionDetailsSchema = z.object({
    id: z.string(),
    name: z.string(),
    slug: z.string(),
    status: z.string().nullable(),
    version: z.number().nullable(),
    created_at: z.string().nullable(),
    updated_at: z.string().nullable(),
    verify_jwt: z.boolean().nullable(),
    import_map: z.boolean().nullable(),
});
const GetEdgeFunctionDetailsOutputSchema = z.array(EdgeFunctionDetailsSchema);
type GetEdgeFunctionDetailsOutput = z.infer<typeof EdgeFunctionDetailsSchema> | null;

// Input schema
const GetEdgeFunctionDetailsInputSchema = z.object({
    function_identifier: z.string().describe('The function ID (UUID) or slug to look up'),
});
type GetEdgeFunctionDetailsInput = z.infer<typeof GetEdgeFunctionDetailsInputSchema>;

// Static JSON Schema for MCP capabilities
const mcpInputSchema = {
    type: 'object',
    properties: {
        function_identifier: {
            type: 'string',
            description: 'The function ID (UUID) or slug to look up',
        },
    },
    required: ['function_identifier'],
};

/**
 * Look up a single edge function from the self-hosted functions directory.
 */
function lookupFunctionFromDir(
    dir: string,
    identifier: string,
    log: ToolContext['log'],
): GetEdgeFunctionDetailsOutput {
    if (!fs.existsSync(dir)) {
        log(`Edge functions directory not found: ${dir}`, 'warn');
        return null;
    }

    // The identifier could be a slug or an fs-<slug> ID.
    const slug = identifier.startsWith('fs-') ? identifier.slice(3) : identifier;
    const funcDir = path.join(dir, slug);

    if (!fs.existsSync(funcDir) || !fs.statSync(funcDir).isDirectory()) {
        return null;
    }

    const indexTs = path.join(funcDir, 'index.ts');
    const indexJs = path.join(funcDir, 'index.js');
    const entryPath = fs.existsSync(indexTs) ? indexTs : fs.existsSync(indexJs) ? indexJs : null;
    if (!entryPath) return null;

    let stat: fs.Stats | undefined;
    try {
        stat = fs.statSync(entryPath);
    } catch {
        // Continue without timestamps
    }

    // Check for verify_jwt config — look for a config.toml or similar
    // Self-hosted Supabase uses verify_jwt from the Kong route config,
    // not a per-function setting. Default to null (unknown).
    let verifyJwt: boolean | null = null;

    // Check for import_map.json in the function directory
    const hasImportMap = fs.existsSync(path.join(funcDir, 'import_map.json'));

    return {
        id: `fs-${slug}`,
        name: slug,
        slug: slug,
        status: 'ACTIVE',
        version: 1,
        created_at: stat?.birthtime?.toISOString() ?? null,
        updated_at: stat?.mtime?.toISOString() ?? null,
        verify_jwt: verifyJwt,
        import_map: hasImportMap,
    };
}

// Tool definition
export const getEdgeFunctionDetailsTool = {
    name: 'get_edge_function_details',
    description: 'Gets detailed information about a specific Supabase Edge Function by ID or slug. On self-hosted instances, falls back to filesystem discovery when the DB table is unavailable.',
    inputSchema: GetEdgeFunctionDetailsInputSchema,
    mcpInputSchema: mcpInputSchema,
    outputSchema: EdgeFunctionDetailsSchema.nullable(),
    execute: async (input: GetEdgeFunctionDetailsInput, context: ToolContext): Promise<GetEdgeFunctionDetailsOutput> => {
        const client = context.selfhostedClient;
        const { function_identifier } = input;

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

        // If DB table exists, query it
        if (hasDbTable) {
            const escapedIdentifier = function_identifier.replace(/'/g, "''");
            const getEdgeFunctionDetailsSql = `
                SELECT
                    id,
                    name,
                    slug,
                    status,
                    version,
                    created_at::text,
                    updated_at::text,
                    verify_jwt,
                    import_map
                FROM supabase_functions.functions
                WHERE id::text = '${escapedIdentifier}' OR slug = '${escapedIdentifier}'
                LIMIT 1
            `;

            const result = await executeSqlWithFallback(client, getEdgeFunctionDetailsSql, true);
            const functions = handleSqlResponse(result, GetEdgeFunctionDetailsOutputSchema);

            if (functions.length === 0) {
                context.log(`Edge function not found: ${function_identifier}`, 'info');
                return null;
            }
            return functions[0];
        }

        // Fallback: filesystem discovery (self-hosted)
        if (context.edgeFunctionsDir) {
            context.log(
                'supabase_functions.functions table not found — falling back to filesystem discovery',
                'info',
            );
            return lookupFunctionFromDir(context.edgeFunctionsDir, function_identifier, context.log);
        }

        context.log(
            'supabase_functions.functions table not found and EDGE_FUNCTIONS_DIR not set. ' +
            'Set --edge-functions-dir or EDGE_FUNCTIONS_DIR to enable filesystem-based edge function discovery on self-hosted instances.',
            'warn',
        );
        return null;
    },
};
