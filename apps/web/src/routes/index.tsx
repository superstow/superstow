import { Wordmark } from "@/components/primitives/Wordmark";

export default function Home() {
  return (
    <main class="min-h-screen flex flex-col items-center justify-center gap-6 p-8">
      <Wordmark size={56} />
      <p class="text-ui text-fg-secondary">
        mondview is being built. Design reference at <a href="/_design">/_design</a>.
      </p>
    </main>
  );
}
