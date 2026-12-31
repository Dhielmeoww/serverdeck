/// <reference types="astro/client" />

declare namespace App {
  interface Locals {
    /** Akun login web (SECURITY_ENABLELOGIN=true). */
    account?: import('./lib/users').Account;
    /** Username akun itu. */
    appUser?: string;
    /** ID cookie login; sesi SSH terikat padanya. */
    loginId?: string;
    /** Keterangan untuk log aktivitas bila tidak bisa dibaca dari badan permintaan. */
    auditDetail?: string;
    /** Catat password salah dari halaman yang sudah login. */
    failedLogin?: (locked: boolean) => void;
  }
}
