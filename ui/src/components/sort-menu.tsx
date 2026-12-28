// A list's order on a phone, where there are no column headings to click.

import { ArrowDownUp } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";

export type Order = { key: string; desc: boolean; label: string };

export function SortMenu({ orders, sort, onSort }: { orders: Order[]; sort: { key: string; desc: boolean }; onSort: (order: Order) => void }) {
  const name = (o: { key: string; desc: boolean }) => `${o.key}:${o.desc}`;
  const now = orders.find((o) => name(o) === name(sort));
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="sm" className="px-2 text-muted-foreground md:hidden" aria-label={`Order: ${now?.label ?? "another"}`}>
          <ArrowDownUp /> {now?.label ?? "Order"}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuRadioGroup value={name(sort)} onValueChange={(v) => onSort(orders.find((o) => name(o) === v)!)}>
          {orders.map((o) => (
            <DropdownMenuRadioItem key={name(o)} value={name(o)}>
              {o.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
