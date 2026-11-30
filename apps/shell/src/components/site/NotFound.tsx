import { A } from "@solidjs/router";
import { SITE_HOME } from "@/lib/routes";
import { Prose, Section } from "./Section";

/**
 * What an address with no page shows. It reads the same for every unknown
 * address and never echoes the address back, so it says nothing about
 * whether a note, folder or account exists.
 */
export function NotFound() {
  return (
    <Section title="Page not found" width="prose">
      <Prose>
        <p>
          There is nothing at this address. <A href={SITE_HOME}>Go to the home page</A>.
        </p>
      </Prose>
    </Section>
  );
}
