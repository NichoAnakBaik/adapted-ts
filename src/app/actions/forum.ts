"use server";

import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/auth";
import { canAccessClass } from "@/lib/access";

export async function getClassForum(classId: string) {
  const session = await getSession();
  if (!session) return null;
  // Hanya anggota kelas (siswa terdaftar, pengajar kelas, atau admin) yang boleh membuka forum
  if (!(await canAccessClass(session, classId))) return null;

  // Find or create the default forum for this class
  let forum = await prisma.forum.findFirst({
    where: { class_id: classId }
  });

  if (!forum) {
    forum = await prisma.forum.create({
      data: { class_id: classId, title: "General Discussion" }
    });
  }

  // Fetch messages with user details
  const messages = await prisma.forumMessage.findMany({
    where: { forum_id: forum.id },
    include: {
      user: { select: { nama_lengkap: true, role: true, username: true } }
    },
    orderBy: { created_at: 'asc' }
  });

  // Fetch class members for tagging
  const classData = await prisma.class.findUnique({
    where: { id: classId },
    include: {
      teacher: { select: { id: true, nama_lengkap: true, username: true, role: true } },
      enrollments: {
        include: {
          student: { select: { id: true, nama_lengkap: true, username: true, role: true } }
        }
      }
    }
  });

  const members = [];
  if (classData?.teacher) {
    members.push(classData.teacher);
  }
  if (classData?.enrollments) {
    members.push(...classData.enrollments.map((e: any) => e.student));
  }

  return { forum, messages, members };
}

export async function postMessage(forumId: string, message: string, parentId?: string) {
  const session = await getSession();
  if (!session || !message?.trim()) return { error: "Pesan tidak valid" };
  if (message.length > 5000) return { error: "Pesan terlalu panjang (maks. 5000 karakter)" };

  const forum = await prisma.forum.findUnique({ where: { id: forumId }, select: { class_id: true } });
  if (!forum || !(await canAccessClass(session, forum.class_id))) return { error: "Akses ditolak" };
  if (parentId) {
    const parent = await prisma.forumMessage.findUnique({ where: { id: parentId }, select: { forum_id: true } });
    if (!parent || parent.forum_id !== forumId) return { error: "Pesan yang dibalas tidak ditemukan" };
  }

  const newMessage = await prisma.forumMessage.create({
    data: {
      forum_id: forumId,
      user_id: session.user.id,
      message: message.trim(),
      parent_id: parentId || null,
    } as any,
    include: { 
      forum: { include: { class: { include: { enrollments: true } } } },
      user: true
    }
  });

  if (session.user.role === "SISWA") {
    await prisma.studentActivityLog.create({
      data: {
        student_id: session.user.id,
        action_type: "FORUM_PARTICIPATION",
        metadata: JSON.stringify({
          classId: newMessage.forum.class_id,
          className: newMessage.forum.class?.name,
          targetName: newMessage.forum.title || newMessage.forum.class?.name
        })
      }
    });
  }

  const { createNotificationsForUsers } = await import("./notification");
  
  // Base recipients: everyone in class except sender
  const studentIds = newMessage.forum.class.enrollments.filter((e: any) => e.status === "APPROVED").map((e: any) => e.student_id);
  const teacherId = newMessage.forum.class.teacher_id;
  const allUserIds = [...studentIds];
  if (teacherId) allUserIds.push(teacherId);
  const recipients = allUserIds.filter(id => id !== session.user.id);
  
  const linkPath = session.user.role === "SISWA" 
      ? `/siswa/forum/${newMessage.forum.class_id}` 
      : session.user.role === "PENGAJAR"
        ? `/pengajar/forum/${newMessage.forum.class_id}`
        : `/admin/forum/${newMessage.forum.class_id}`;

  // Extract Mentions using regex
  const mentionRegex = /@([a-zA-Z0-9_]+)/g;
  const matches = [...message.matchAll(mentionRegex)];
  const mentionedUsernames = matches.map(m => m[1]);

  if (mentionedUsernames.length > 0) {
    // Hanya user yang memang anggota kelas ini yang dikirimi notifikasi mention
    const memberIds = new Set([...studentIds, ...(teacherId ? [teacherId] : [])]);
    const mentionedUsers = (await prisma.user.findMany({
      where: { username: { in: mentionedUsernames } }
    })).filter(u => memberIds.has(u.id));
    
    const mentionedUserIds = mentionedUsers.map(u => u.id).filter(id => id !== session.user.id);
    
    if (mentionedUserIds.length > 0) {
      await createNotificationsForUsers(
        mentionedUserIds,
        "Seseorang menyebut Anda",
        `${newMessage.user.nama_lengkap} menyebut Anda dalam sebuah kiriman di forum ${newMessage.forum.class.name}.`,
        linkPath
      );
      // Remove mentioned users from general recipients so they don't get double notification
      for (const id of mentionedUserIds) {
        const index = recipients.indexOf(id);
        if (index > -1) recipients.splice(index, 1);
      }
    }
  }

  // Send general notification
  if (recipients.length > 0 && !parentId) {
    await createNotificationsForUsers(
      recipients,
      "Pesan Forum Baru",
      `${newMessage.user.nama_lengkap} membuat kiriman baru di forum ${newMessage.forum.class.name}.`,
      linkPath
    );
  } else if (recipients.length > 0 && parentId) {
    // If it's a reply, maybe only notify the parent author + mentions?
    // For now, we just notify the parent author if they are in the class
    const parentMsg = await prisma.forumMessage.findUnique({ where: { id: parentId } });
    if (parentMsg && parentMsg.user_id !== session.user.id) {
      await createNotificationsForUsers(
        [parentMsg.user_id],
        "Balasan Baru",
        `${newMessage.user.nama_lengkap} membalas kiriman Anda di forum ${newMessage.forum.class.name}.`,
        linkPath
      );
    }
  }

  return { success: true };
}

export async function deleteForumMessage(messageId: string) {
  const session = await getSession();
  if (!session) return { error: "Akses ditolak" };

  const message = await prisma.forumMessage.findUnique({ where: { id: messageId } });
  if (!message) return { error: "Pesan tidak ditemukan" };
  
  // Allow admins or the message author to delete
  if (message.user_id !== session.user.id && session.user.role !== "ADMIN") {
    return { error: "Anda tidak berhak menghapus pesan ini" };
  }

  await prisma.forumMessage.delete({ where: { id: messageId } });
  return { success: true };
}

export async function toggleForumReaction(messageId: string, emoji: string) {
  const session = await getSession();
  if (!session) return { error: "Akses ditolak" };

  const message = await prisma.forumMessage.findUnique({ 
    where: { id: messageId },
    include: { forum: true } 
  });
  if (!message) return { error: "Pesan tidak ditemukan" };
  if (!(await canAccessClass(session, message.forum.class_id))) return { error: "Akses ditolak" };
  if (!emoji || emoji.length > 16) return { error: "Reaksi tidak valid" };

  let reactionsObj: Record<string, string[]> = {};
  if (message.reactions) {
    try {
      reactionsObj = JSON.parse(message.reactions);
    } catch (e) { }
  }

  // Initialize array for emoji if not exists
  if (!reactionsObj[emoji]) {
    reactionsObj[emoji] = [];
  }

  const userId = session.user.id;
  const userIndex = reactionsObj[emoji].indexOf(userId);
  let added = false;

  if (userIndex > -1) {
    // Remove reaction
    reactionsObj[emoji].splice(userIndex, 1);
  } else {
    // Add reaction
    reactionsObj[emoji].push(userId);
    added = true;
  }

  // Clean up empty emoji keys
  if (reactionsObj[emoji].length === 0) {
    delete reactionsObj[emoji];
  }

  await prisma.forumMessage.update({
    where: { id: messageId },
    data: { reactions: JSON.stringify(reactionsObj) }
  });

  if (added && message.user_id !== session.user.id) {
    const { createNotificationsForUsers } = await import("./notification");
    
    // Fetch the user's name since session doesn't store nama_lengkap
    const currentUser = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: { nama_lengkap: true }
    });
    const fullName = currentUser?.nama_lengkap || session.user.username;

    // Gunakan generic link /siswa, /pengajar, dll akan direplace otomatis saat di-fetch oleh getUserNotifications
    const linkPath = `/siswa/forum/${message.forum.class_id}`;
    
    await createNotificationsForUsers(
      [message.user_id],
      "Reaksi Baru",
      `${fullName} memberikan reaksi ${emoji} pada pesan Anda di forum.`,
      linkPath
    );
  }

  return { success: true };
}
