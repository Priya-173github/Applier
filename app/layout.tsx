import "./globals.css";
import type { Metadata, Viewport } from "next";
import { get } from "@/lib/db";
import Sidebar from "@/components/Sidebar";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Applier", description: "Personal job application agent", manifest: "/manifest.webmanifest" };
export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: "#eceef4" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  const open = get<{ n: number }>("SELECT COUNT(*) n FROM action_items WHERE status = 'open'")?.n ?? 0;
  return (
    <html lang="en">
      <body>
        <div className="shell">
          <Sidebar openActions={open} />
          <div className="content">{children}</div>
        </div>
      </body>
    </html>
  );
}
