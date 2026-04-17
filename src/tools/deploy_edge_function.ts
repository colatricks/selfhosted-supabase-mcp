import { z } from 'zod';
import type { ToolContext, ToolPrivilegeLevel } from './types.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execSync } from 'node:child_process';

// Input schema
const DeployEdgeFunctionInputSchema = z.object({
    slug: z
        .string()
        .regex(/^[a-z0-9][a-z0-9_-]*$/, 'Slug must be lowercase alphanumeric with hyphens/underscores')
        .describe('The function slug (directory name). Must be lowercase alphanumeric with hyphens or underscores.'),
    source_code: z
        .string()
        .min(1)
        .describe('The TypeScript/JavaScript source code for the edge function entry point (index.ts).'),
    import_map: z
        .string()
        .optional()
        .describe('Optional import_map.json content. If provided, written alongside the entry point.'),
    verify_jwt: z
        .boolean()
        .optional()
        .describe('Whether the function should verify JWT tokens. Informational only — actual JWT verification is configured in Kong routes.'),
});
type DeployEdgeFunctionInput = z.infer<typeof DeployEdgeFunctionInputSchema>;

// Output schema
const DeployEdgeFunctionOutputSchema = z.object({
    success: z.boolean(),
    slug: z.string(),
    path: z.string(),
    message: z.string(),
    runtime_restarted: z.boolean(),
});

// Static JSON Schema for MCP capabilities
const mcpInputSchema = {
    type: 'object',
    properties: {
        slug: {
            type: 'string',
            description:
                'The function slug (directory name). Must be lowercase alphanumeric with hyphens or underscores.',
        },
        source_code: {
            type: 'string',
            description:
                'The TypeScript/JavaScript source code for the edge function entry point (index.ts).',
        },
        import_map: {
            type: 'string',
            description:
                'Optional import_map.json content. If provided, written alongside the entry point.',
        },
        verify_jwt: {
            type: 'boolean',
            description:
                'Whether the function should verify JWT tokens. Informational only — actual JWT verification is configured in Kong routes.',
        },
    },
    required: ['slug', 'source_code'],
};

/**
 * Restart the edge-runtime container so it picks up the new/updated function.
 * Uses the Docker CLI via the mounted /var/run/docker.sock.
 */
function restartEdgeRuntime(containerName: string, log: ToolContext['log']): boolean {
    try {
        log(`Restarting edge-runtime container: ${containerName}`, 'info');
        execSync(`docker restart ${containerName}`, {
            timeout: 30_000,
            stdio: ['pipe', 'pipe', 'pipe'],
        });
        log(`Edge-runtime container restarted successfully`, 'info');
        return true;
    } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        log(`Failed to restart edge-runtime container: ${msg}`, 'error');
        return false;
    }
}

// Tool definition
export const deployEdgeFunctionTool = {
    name: 'deploy_edge_function',
    description:
        'Deploys (creates or updates) a Supabase Edge Function on a self-hosted instance. ' +
        'Writes the function source to the edge functions directory and restarts the edge-runtime container. ' +
        'Requires EDGE_FUNCTIONS_DIR and EDGE_RUNTIME_CONTAINER environment variables.',
    inputSchema: DeployEdgeFunctionInputSchema,
    mcpInputSchema: mcpInputSchema,
    outputSchema: DeployEdgeFunctionOutputSchema,
    privilegeLevel: 'privileged' as ToolPrivilegeLevel,
    execute: async (
        input: DeployEdgeFunctionInput,
        context: ToolContext,
    ): Promise<z.infer<typeof DeployEdgeFunctionOutputSchema>> => {
        const { slug, source_code, import_map } = input;
        const dir = context.edgeFunctionsDir;
        const containerName = context.edgeRuntimeContainer;

        if (!dir) {
            throw new Error(
                'EDGE_FUNCTIONS_DIR is not set. Cannot deploy edge functions without a target directory.',
            );
        }

        if (!fs.existsSync(dir)) {
            throw new Error(`Edge functions directory does not exist: ${dir}`);
        }

        const funcDir = path.join(dir, slug);
        const isUpdate = fs.existsSync(funcDir);
        const action = isUpdate ? 'updated' : 'created';

        // Create the function directory if it doesn't exist
        if (!isUpdate) {
            fs.mkdirSync(funcDir, { recursive: true });
        }

        // Write the entry point
        const entryPath = path.join(funcDir, 'index.ts');
        fs.writeFileSync(entryPath, source_code, 'utf-8');
        context.log(`Wrote ${entryPath} (${source_code.length} bytes)`, 'info');

        // Write import_map.json if provided
        if (import_map) {
            const importMapPath = path.join(funcDir, 'import_map.json');
            fs.writeFileSync(importMapPath, import_map, 'utf-8');
            context.log(`Wrote ${importMapPath}`, 'info');
        }

        // Restart the edge-runtime container if we know its name
        let runtimeRestarted = false;
        if (containerName) {
            runtimeRestarted = restartEdgeRuntime(containerName, context.log);
        } else {
            context.log(
                'EDGE_RUNTIME_CONTAINER not set — function files written but edge-runtime was NOT restarted. ' +
                'The function will be picked up on the next container restart.',
                'warn',
            );
        }

        return {
            success: true,
            slug,
            path: funcDir,
            message: `Edge function '${slug}' ${action} successfully.${runtimeRestarted ? ' Edge-runtime restarted.' : ' Edge-runtime NOT restarted (set EDGE_RUNTIME_CONTAINER to enable auto-restart).'}`,
            runtime_restarted: runtimeRestarted,
        };
    },
};
