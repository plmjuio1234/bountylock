import { notFound } from "next/navigation";

// Next discovers this .dev.tsx route only in development.
export const dynamic = "force-dynamic";

export default async function DevelopmentShowcasePage() {
  if (process.env.NODE_ENV !== "development") {
    notFound();
  }

  const { Showcase } = await import("./showcase");
  return <Showcase />;
}
