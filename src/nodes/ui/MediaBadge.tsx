// A stream's media type as a small octagon with its letter (V, A, S …) in the media colour.

const LETTERS: Record<string, string> = { video: "V", audio: "A", subtitle: "S", data: "D", attachment: "T" };

export function MediaBadge({ media }: { media?: string }) {
  const name = media || "unknown";
  return (
    <span className={`media-badge media-${name}`} title={name} role="img" aria-label={name}>
      {LETTERS[name] ?? "?"}
    </span>
  );
}
