import { ForbiddenException } from '@nestjs/common';
import { AuthenticatedUser } from '../decorators/current-user.decorator';

export const ROLE_RANK: Record<string, number> = {
  EMPLOYEE: 1,
  HR_MANAGER: 2,
  HR_ADMIN: 3,
  SUPER_ADMIN: 4,
};

export function getHighestRoleRank(roles: string[] = [], isSuperAdmin = false): number {
  if (isSuperAdmin) return ROLE_RANK.SUPER_ADMIN;
  return roles.reduce((max, r) => Math.max(max, ROLE_RANK[r] ?? 0), 0);
}

export function assertCanManageTargetAccount(
  targetEmployee: { user?: { isSuperAdmin?: boolean; roles?: Array<{ role: { name: any } }> } | null },
  caller: AuthenticatedUser,
  actionLabel: string,
): void {
  const isSuperAdmin = Boolean(caller.isSuperAdmin || caller.roles?.includes('SUPER_ADMIN'));
  if (isSuperAdmin || !targetEmployee?.user) return;
  const targetRoles = (targetEmployee.user.roles || []).map((r) => r.role.name.toString());
  if (
    getHighestRoleRank(targetRoles, Boolean(targetEmployee.user.isSuperAdmin)) >=
    getHighestRoleRank(caller.roles, isSuperAdmin)
  ) {
    throw new ForbiddenException(`You cannot ${actionLabel} an account with equal or higher privileges`);
  }
}
