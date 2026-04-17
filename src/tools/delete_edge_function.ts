import { z } from 'zod';
import type { ToolContext, ToolPrivilegeLevel } from './types.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execSync } from 'node:child_process';

// Input schema
const DeleteEdgeFunctionInputSchema = z.object({
    slug: z
        .string()
        .regex(/^[a-z0-9][a-z0-9_-]*$/, 'Slug must be lowercase alphanumeric with hyphens/underscores')
        .describe('The function slug (directory name) to delete.'),
});
type DeleteEdgeFunctionInput = z.infer<typeof DeleteEdgeFunctionInputSchema>;

// Output schema
const DeleteEdgeFunctionOutputSchema = z.object({
    success: z.boolean(),
    slug: z.string(),
    message: z.string(),
    runtime_restarted: z.boolean(),
    files_removed: z.array(z.string()),
});

// Static JSON Schema for MCP capabilities
const mcpInputSchema = {
    type: 'object',
    properties: {
        slug: {
            type: 'string',
            description: 'The function slug (directory name) to delete.',
        },
    },
    required: ['slug'],
};

/**
 * Recursively collect all file paths in a directory (for reporting what was removed).
 */
function listFilesRecursive(dir: string): string[] {
    const files: string[] = [];
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            files.push(...listFilesRecursive(fullPath));
        } else {
            files.push(fullPath);
        }
    }
    return files;
}

/**
 * Restart the edge-runtime container so it stops serving the deleted function.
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
export const deleteEdgeFunctionTool = {
    name: 'delete_edge_function',
    description:
        'Deletes a Supabase Edge Function from a self-hosted instance. ' +
        'Removes the function directory from the edge functions directory and restarts the edge-runtime container. ' +
        'Requires EDGE_FUNCTIONS_DIR and EDGE_RUNTIME_CONTAINER environment variables.',
    inputSchema: DeleteEdgeFunctionInputSchema,
    mcpInputSchema: mcpInputSchema,
    outputSchema: DeleteEdgeFunctionOutputSchema,
    privilegeLevel: 'privileged' as ToolPrivilegeLevel,
    execute: async (
        input: DeleteEdgeFunctionInput,
        context: ToolContext,
    ): Promise<z.infer<typeof DeleteEdgeFunctionOutputSchema>> => {
        const { slug } = input;
        const dir = context.edgeFunctionsDir;
        const containerName = context.edgeRuntimeContainer;

        if (!dir) {
            throw new Error(
                'EDGE_FUNCTIONS_DIR is not set. Cannot delete edge functions without a target directory.',
            );
        }

        const funcDir = path.join(dir, slug);

        // Validate the slug doesn't try path traversal
        const resolved = path.resolve(funcDir);
        const resolvedDir = path.resolve(dir);
        if (!resolved.startsWith(resolvedDir + path.sep)) {
            throw new Error('Invalid slug — path traversal detected.');
        }

        if (!fs.existsSync(funcDir)) {
            throw new Error(`Edge function '${slug}' not found at ${funcDir}`);
        }

        if (!fs.statSync(funcDir).isDirectory()) {
            throw new Error(`'${slug}' exists but is not a directory`);
        }

        // Collect files before deletion for reporting
        const filesRemoved = listFilesRecursive(funcDir);

        // Remove the function directory recursively
        context.log(`Removing edge function directory: ${funcDir}`, 'info');
        fs.rmSync(funcDir, { recursive: true, force: true });
        context.log(`Removed ${filesRemoved.length} file(s)`, 'info');

        // Restart the edge-runtime container
        let runtimeRestarted = false;
        if (containerName) {
            runtimeRestarted = restartEdgeRuntime(containerName, context.log);
        } else {
            context.log(
                'EDGE_RUNTIME_CONTAINER not set — function files removed but edge-runtime was NOT restarted. ' +
                'The function will stop being served on the next container restart.',
                'warn',
            );
        }

        return {
            success: true,
            slug,
            message: `Edge function '${slug}' deleted successfully (${filesRemoved.length} file(s) removed).${runtimeRestarted ? ' Edge-runtime restarted.' : ' Edge-runtime NOT restarted (set EDGE_RUNTIME_CONTAINER to enable auto-restart).'}`,
            runtime_restarted: runtimeRestarted,
            files_removed: filesRemoved,
        };
    },
};
