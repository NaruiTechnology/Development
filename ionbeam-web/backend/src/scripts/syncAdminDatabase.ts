import { getAdminDatabaseLastSyncAt, pgConnectionFromAdminConfig, syncAdminDatabaseToLocal } from "../adminDbService";
import { readAdminWithBackup } from "../configManager";

async function main(): Promise<void> {
  const adminConfig = await readAdminWithBackup();
  const remote = pgConnectionFromAdminConfig(adminConfig.data);
  await syncAdminDatabaseToLocal(remote);
  const lastSyncAt = getAdminDatabaseLastSyncAt();
  if (!lastSyncAt) throw new Error("Database restore completed but its success timestamp could not be read.");
  console.log(lastSyncAt);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
