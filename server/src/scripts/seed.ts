import { getConfig } from "../config.ts";
import { withTransaction } from "../db/client.ts";
import { findUserByPhone, userRoles } from "../services/account.ts";
import { writeAudit } from "../services/audit.ts";
import { STAFF_ROLES, type StaffRole } from "../../../shared/enums.ts";

/**
 * 首次管理员只能通过受控一次性命令建立，禁止“首个注册用户自动管理员”。
 * 用法：BOOTSTRAP_STAFF_PHONE=13xxxxxxxxx BOOTSTRAP_STAFF_ROLE=SUPER_ADMIN npm run seed
 * 该命令不会创建用户；目标手机号必须已通过正常流程注册。
 */
async function main(): Promise<void> {
  const config = getConfig();
  if (config.isProduction) {
    throw new Error("该命令禁止在生产环境直接运行，请使用受控运维流程");
  }
  const phone = config.BOOTSTRAP_STAFF_PHONE?.trim();
  if (!phone) {
    console.log("未设置 BOOTSTRAP_STAFF_PHONE，跳过运营角色初始化。");
    return;
  }
  const role = config.BOOTSTRAP_STAFF_ROLE as StaffRole;
  if (!(STAFF_ROLES as readonly string[]).includes(role)) throw new Error(`角色不合法：${role}`);
  const user = await findUserByPhone(phone);
  if (!user) {
    throw new Error("该手机号尚未注册，请先用正常流程完成注册后再授予运营角色");
  }
  await withTransaction(async (client) => {
    await client.query(
      `INSERT INTO staff_roles (user_id, role)
       SELECT $1,$2 WHERE NOT EXISTS (
         SELECT 1 FROM staff_roles WHERE user_id=$1 AND role=$2 AND revoked_at IS NULL
       )`,
      [user.id, role],
    );
    await writeAudit(
      { actorId: null, actorType: "SYSTEM", action: "STAFF_ROLE_GRANTED", resourceType: "user", resourceId: user.id, reason: role },
      client,
    );
  });
  console.log(`已授予 ${user.nickname} 角色 ${role}；请尽快在后台完成第二因素绑定。`);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
