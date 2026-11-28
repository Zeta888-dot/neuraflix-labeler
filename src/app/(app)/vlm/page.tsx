import type { Metadata } from "next";
import { Suspense } from "react";
import { redirect } from "next/navigation";
import { Skeleton, SkeletonTranslationCard } from "@/components/ui/skeleton";
import { PageHeader } from "@/components/ui/page";
import { getSessionUser } from "@/lib/auth";
import { VlmWorkspace } from "./vlm-workspace";

export const metadata: Metadata = {
  title: "VLM translation",
};

/* The claim happens in a server action when the workspace loads, so a page that
   is only prefetched never reserves a sample. */
export default function VlmPage() {
  return (
    <>
      <PageHeader
        title="VLM translation"
        description="Translate the English turns of one image sample into Khowar. One sample is claimed for you and held for 30 minutes."
      />
      <Suspense fallback={<VlmSkeleton />}>
        <VlmWorkspaceLoader />
      </Suspense>
    </>
  );
}

async function VlmWorkspaceLoader() {
  const user = await getSessionUser();
  if (!user) redirect("/login");

  return <VlmWorkspace userId={user.id} />;
}

function VlmSkeleton() {
  return (
    <div className="mt-6" aria-hidden="true">
      <Skeleton className="h-3.5 w-48" />
      <Skeleton className="mt-4 h-64 w-full rounded-lg" />
      <div className="mt-4 flex flex-col gap-4">
        <SkeletonTranslationCard fieldHeight="h-24" />
        <SkeletonTranslationCard fieldHeight="h-24" />
      </div>
    </div>
  );
}
