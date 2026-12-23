import { displaySiteDomain, type Site } from "@edgeweir/contract";
import { useMutation } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { ControlledConfirmDialog } from "@/components/confirm-dialog";
import { m } from "@/lib/i18n";
import { orpc } from "@/lib/orpc";
import { toast } from "@/lib/toast";

export function SitePurgeDialog({
  site,
  open,
  onOpenChange,
}: {
  site: Site;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const navigate = useNavigate();
  const purge = useMutation({
    ...orpc.sites.purgeAll.mutationOptions(),
    meta: { invalidates: [orpc.cacheTasks.key()] },
  });
  return (
    <ControlledConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      destructive={false}
      title={m.sites_purge()}
      note={site.domains.map(displaySiteDomain).join(", ")}
      onConfirm={async () => {
        await purge.mutateAsync({ id: site.id });
        toast.success(m.sites_purged(), {
          action: {
            label: m.purge_view_tasks(),
            onClick: () => void navigate({ to: "/purge", search: { site: site.id } }),
          },
        });
      }}
    />
  );
}
