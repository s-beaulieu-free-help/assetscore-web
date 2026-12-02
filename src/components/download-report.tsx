"use client";

export function DownloadReport({ filename, html, label = "Download report" }: { filename: string; html: string; label?: string }) {
  return (
    <button
      type="button"
      onClick={() => {
        const url = URL.createObjectURL(new Blob([html], { type: "text/html" }));
        const link = document.createElement("a");
        link.href = url;
        link.download = filename;
        link.click();
        URL.revokeObjectURL(url);
      }}
      className="inline-flex h-11 items-center rounded-full border border-line px-5 text-sm font-medium transition hover:bg-white/5"
    >
      {label}
    </button>
  );
}
