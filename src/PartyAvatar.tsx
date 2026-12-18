// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// One Watch Party member's avatar: their AniList character or uploaded
// picture, else their initials (an older relay or client, a picture that has
// not arrived, or one that failed to load). Used by the in-player pill, the
// waiting room and the party panel; each passes its own shape and state
// colours (`initialsClassName` tints the initials disc, `pictureClassName`
// rings a picture, which hides the tint).
//
// `preview` (another member's avatar): resting the pointer on a picture shows
// a bigger one beside it, with the member's name and the character's. The
// character's bigger AniList picture loads only then. The card is portalled
// to the body, takes no pointer, and goes with the pointer.

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { WatchMember } from "./watchTogether/types";
import { isAvatarImage } from "./watchTogether/store";
import { characterIdOfTag, useCharacter } from "./partyAvatars";

export function memberInitials(name: string): string {
  return Array.from(name || "?").slice(0, 2).join("");
}

interface MemberPicture {
  src: string;
  /** The bigger picture for the preview (a character's), else null. */
  large: string | null;
  /** The character's name, for an AniList pick. */
  character: string | null;
}

/** The picture a member's avatar tag names, or null for initials. */
export function useMemberPicture(member: WatchMember, images: Record<string, string>): MemberPicture | null {
  const id = characterIdOfTag(member.avatar);
  const ch = useCharacter(id);
  if (id != null) return ch ? { src: ch.image, large: ch.large, character: ch.name || null } : null;
  if (typeof member.avatar === "string" && member.avatar.startsWith("c:")) {
    const img = images[member.id];
    return isAvatarImage(img) ? { src: img, large: null, character: null } : null;
  }
  return null;
}

export interface AvatarPreviewOptions {
  /** The member line on the card (their name, and the state the avatar shows). */
  caption: string;
  /** Over the video: the player material; elsewhere a floating tip. */
  glass: "player" | "float";
}

const PREVIEW_DELAY_MS = 220;

export function PartyAvatar({
  member, images, className, initialsClassName = "", pictureClassName = "", title, preview, children,
}: {
  member: WatchMember;
  images: Record<string, string>;
  /** Shape and size, shared by both looks. */
  className: string;
  initialsClassName?: string;
  pictureClassName?: string;
  title?: string;
  /** A bigger picture on hover (others' avatars only). */
  preview?: AvatarPreviewOptions;
  /** Marks drawn over the avatar (a crown, a ring). */
  children?: ReactNode;
}) {
  const pic = useMemberPicture(member, images);
  const [failed, setFailed] = useState<string | null>(null);
  const shown = pic && failed !== pic.src ? pic : null;
  const ref = useRef<HTMLSpanElement>(null);
  const [hoverAt, setHoverAt] = useState<DOMRect | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const canPreview = !!preview && !!shown;

  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  // The card goes when the page moves, the window loses focus, or a press.
  useEffect(() => {
    if (!hoverAt) return;
    const hide = () => setHoverAt(null);
    window.addEventListener("scroll", hide, true);
    window.addEventListener("blur", hide);
    window.addEventListener("pointerdown", hide, true);
    return () => {
      window.removeEventListener("scroll", hide, true);
      window.removeEventListener("blur", hide);
      window.removeEventListener("pointerdown", hide, true);
    };
  }, [hoverAt]);
  // And when the avatar stops being a picture.
  useEffect(() => {
    if (canPreview) return;
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setHoverAt(null);
  }, [canPreview]);

  const enter = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      const r = ref.current?.getBoundingClientRect();
      if (r) setHoverAt(r);
    }, PREVIEW_DELAY_MS);
  };
  const leave = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setHoverAt(null);
  };

  return (
    <span
      ref={ref}
      // With a preview the card names the member: an empty title also keeps
      // an ancestor's native tooltip from covering it.
      title={canPreview ? "" : title}
      className={`${className} ${shown ? pictureClassName : initialsClassName}`}
      onPointerEnter={canPreview ? enter : undefined}
      onPointerLeave={canPreview ? leave : undefined}
    >
      {shown ? (
        <img
          src={shown.src}
          alt=""
          draggable={false}
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() => setFailed(shown.src)}
          className="absolute inset-0 w-full h-full rounded-full object-cover pointer-events-none select-none"
        />
      ) : (
        memberInitials(member.name)
      )}
      {children}
      {canPreview && hoverAt && shown && preview && (
        <AvatarPreviewCard at={hoverAt} pic={shown} caption={preview.caption} glass={preview.glass} />
      )}
    </span>
  );
}

const CARD_W = 164;
const EDGE = 8;

function AvatarPreviewCard({ at, pic, caption, glass }: {
  at: DOMRect; pic: MemberPicture; caption: string; glass: "player" | "float";
}) {
  const card = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  // A character's art is a portrait; an upload is square.
  const portrait = pic.character != null;
  const [src, setSrc] = useState(pic.large ?? pic.src);
  // Placed once it has a size: below the avatar, above when there is no room.
  useLayoutEffect(() => {
    const h = card.current?.offsetHeight ?? 0;
    const left = Math.min(Math.max(EDGE, at.left + at.width / 2 - CARD_W / 2), window.innerWidth - CARD_W - EDGE);
    const below = at.bottom + 10;
    const top = below + h + EDGE <= window.innerHeight ? below : Math.max(EDGE, at.top - 10 - h);
    setPos({ left, top });
  }, [at]);
  return createPortal(
    <div
      ref={card}
      aria-hidden
      className={`${glass === "player" ? "aura-glass-player" : "aura-float-glass aura-glass-tip"}
                  aura-glass-pop-in fixed z-[10080] pointer-events-none rounded-2xl p-2 flex flex-col items-center gap-1`}
      style={{ width: CARD_W, left: pos?.left ?? 0, top: pos?.top ?? 0, visibility: pos ? "visible" : "hidden" }}
    >
      <img
        src={src}
        alt=""
        draggable={false}
        decoding="async"
        referrerPolicy="no-referrer"
        // The bigger picture failed: the small one, stretched, beats nothing.
        onError={() => { if (src !== pic.src) setSrc(pic.src); }}
        className={`w-full rounded-xl object-cover bg-white/5 ${portrait ? "h-[222px]" : "h-[148px]"}`}
      />
      <span className="max-w-full px-1 pt-0.5 text-[12.5px] font-semibold text-white/90 truncate">{caption}</span>
      {pic.character && (
        <span className="max-w-full px-1 -mt-0.5 text-[11.5px] text-white/65 truncate">{pic.character}</span>
      )}
    </div>,
    document.body,
  );
}

/** A small picture of a character or an upload (the picker's own previews). */
export function AvatarPicture({ src, className }: { src: string; className: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <span className={`${className} bg-white/10`} />;
  return (
    <img
      src={src}
      alt=""
      draggable={false}
      decoding="async"
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className={`${className} object-cover select-none`}
    />
  );
}
