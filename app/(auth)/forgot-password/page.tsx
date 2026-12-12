import { redirect } from "next/navigation";

/** Sethly has no passwords any more; old bookmarks and emails land on email sign-in. */
export default function ForgotPasswordPage() {
  redirect("/login?notice=password");
}
