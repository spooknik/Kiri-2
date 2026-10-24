import { ProfileView } from "@/components/profile/profile-view";
import { requirePageUser } from "@/lib/auth/session";

export default async function ProfilePage() {
  await requirePageUser();
  return <ProfileView />;
}
