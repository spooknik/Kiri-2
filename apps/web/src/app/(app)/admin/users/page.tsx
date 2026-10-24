import { UsersTable } from "@/components/admin/users-table";
import { requirePageUser } from "@/lib/auth/session";

export default async function AdminUsersPage() {
  const user = await requirePageUser();
  return <UsersTable currentUserId={user.id} />;
}
