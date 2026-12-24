import type { Pool } from 'pg';
import { DomainError } from './errors';

export const idParams = {
  params: { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } },
};

export async function requireTenant(pool: Pool, id: string): Promise<void> {
  const { rowCount } = await pool.query('SELECT 1 FROM tenants WHERE id = $1', [id]);
  if (rowCount === 0) throw new DomainError(404, 'TENANT_NOT_FOUND', 'No such tenant');
}
