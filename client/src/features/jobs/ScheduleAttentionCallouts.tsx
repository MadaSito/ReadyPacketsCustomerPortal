import { useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { SCHEDULE_ATTENTION_TITLE } from "@shared/jobInterruptions";
import { useTRPC } from "@/lib/trpc";
import { Callout, DateTime } from "@/ui";

export interface ScheduleAttentionCalloutsProps {
  /** On /admin/jobs, filters the list by jobType; omit on /admin/maintenance to link to /admin/jobs. */
  onShowRuns?: (jobType: string) => void;
}

const linkClass =
  "mt-2 inline-flex min-h-11 items-center font-medium text-ink underline underline-offset-4 hover:text-action focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus";

export function ScheduleAttentionCallouts({ onShowRuns }: ScheduleAttentionCalloutsProps) {
  const trpc = useTRPC();
  const query = useQuery(trpc.jobs.admin.scheduleAttention.queryOptions(undefined, { retry: false }));
  const items = query.data?.items ?? [];
  if (items.length === 0) return null;

  return (
    <div className="mb-4 flex min-w-0 flex-col gap-3" data-rp-schedule-attention="">
      {items.map((item) => {
        const streak = item.streakLength > 99 ? "more than 99" : String(item.streakLength);
        return (
          <Callout key={item.scheduleName} tone="danger" live="assertive" title={SCHEDULE_ATTENTION_TITLE}>
            <p className="min-w-0 break-words">
              {item.scheduleName} has not completed for {streak} scheduled runs in a row, since <DateTime value={item.since} />. Open its runs below and check the reason of the latest one.
            </p>
            {onShowRuns ? (
              <a
                href={`/admin/jobs?type=${encodeURIComponent(item.jobType)}`}
                className={linkClass}
                onClick={(event) => {
                  event.preventDefault();
                  onShowRuns(item.jobType);
                }}
              >
                Show these runs
              </a>
            ) : (
              <Link href="/admin/jobs" className={linkClass}>
                Open Jobs
              </Link>
            )}
          </Callout>
        );
      })}
    </div>
  );
}
