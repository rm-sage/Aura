// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// One Watch Party member's avatar: their AniList character or uploaded
// picture, else their initials (an older relay or client, a picture that has
// not arrived, or one that failed to load). Used by the in-player pill, the
// waiting room and the party panel; each passes its own shape and state
// colours (`initialsClassName` tints the initials disc, `pictureClassName`
// rings a picture, which hides the tint).

import { useState, type ReactNode } from "react";
import type { WatchMember } from "./watchTogether/types";
import { isAvatarImage } from "./watchTogether/store";
import { characterIdOfTag, useCharacter } from "./partyAvatars";

export function memberInitials(name: string): string {
  return Array.from(name || "?").slice(0, 2).join("");
}

/** The picture a member's avatar tag names, or null for initials. */
export function useMemberPicture(member: WatchMember, images: Record<string, string>): string | null {
  const id = characterIdOfTag(member.avatar);
  const ch = useCharacter(id);
  if (id != null) return ch?.image ?? null;
  if (typeof member.avatar === "string" && member.avatar.startsWith("c:")) {
    const img = images[member.id];
    return isAvatarImage(img) ? img : null;
  }
  return null;
}

export function PartyAvatar({
  member, images, className, initialsClassName = "", pictureClassName = "", title, children,
}: {
  member: WatchMember;
  images: Record<string, string>;
  /** Shape and size, shared by both looks. */
  className: string;
  initialsClassName?: string;
  pictureClassName?: string;
  title?: string;
  /** Marks drawn over the avatar (a crown, a ring). */
  children?: ReactNode;
}) {
  const src = useMemberPicture(member, images);
  const [failed, setFailed] = useState<string | null>(null);
  const shown = src && failed !== src ? src : null;
  return (
    <span title={title} className={`${className} ${shown ? pictureClassName : initialsClassName}`}>
      {shown ? (
        <img
          src={shown}
          alt=""
          draggable={false}
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() => setFailed(shown)}
          className="absolute inset-0 w-full h-full rounded-full object-cover pointer-events-none select-none"
        />
      ) : (
        memberInitials(member.name)
      )}
      {children}
    </span>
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
