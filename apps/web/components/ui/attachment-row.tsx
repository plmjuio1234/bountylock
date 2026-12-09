import { Icon } from "./icons";

export function AttachmentRow({
  fileName,
  fileType,
  fileSize,
  href,
  state = "available",
}: {
  fileName: string;
  fileType: string;
  fileSize: string;
  href?: string;
  state?: "available" | "uploading" | "unavailable";
}) {
  return (
    <div className={`bl-attachment${state !== "available" ? ` bl-attachment--${state}` : ""}`}>
      <Icon className="bl-attachment__file" name="attachment" size={28} />
      <div className="bl-attachment__details">
        <strong className="bl-attachment__name">{fileName}</strong>
        <span className="bl-attachment__meta">
          {state === "uploading" ? "Uploading" : `${fileType} · ${fileSize}`}
        </span>
      </div>
      {state === "available" && href ? (
        <a
          aria-label={`${fileName} 다운로드`}
          className="bl-button bl-button--neutral bl-button--compact bl-attachment__action"
          download={fileName}
          href={href}
        >
          <Icon name="download" size={18} />
          <span>다운로드</span>
        </a>
      ) : (
        <span className="bl-attachment__state" role={state === "uploading" ? "status" : undefined}>
          {state === "uploading" ? "업로드 중" : state === "unavailable" ? "다운로드할 수 없음" : "다운로드 없음"}
        </span>
      )}
    </div>
  );
}
