import "./globals.css";
import type { Metadata, Viewport } from "next";
import Link from "next/link";
import { get } from "@/lib/db";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Applier", description: "Personal job application agent", manifest: "/manifest.webmanifest" };
export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: "#0f1115" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  const open = get<{ n: number }>("SELECT COUNT(*) n FROM action_items WHERE status = 'open'")?.n ?? 0;
  return (
    <html lang="en">
      <body>
        <nav>
          <Link href="/" className="brand">Applier</Link>
          <Link href="/">Today</Link>
          <Link href="/jobs">Jobs</Link>
          <Link href="/actions-needed">Action needed{open > 0 && <span className="badge">{open}</span>}</Link>
          <Link href="/answers">Answer bank</Link>
          <Link href="/profile">Profile</Link>
          <Link href="/settings">Settings</Link>
        </nav>
        <main>{children}</main>
      </body>
    </html>
  );
}
