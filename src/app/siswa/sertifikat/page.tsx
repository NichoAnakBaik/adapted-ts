import React from "react";
import SiswaSertifikatClient from "./SiswaSertifikatClient";
import { getStudentCertificates } from "@/app/actions/siswa";

import { lockForDemoGuest } from "@/lib/demoGuard";
export default async function SiswaSertifikatPage() {
  await lockForDemoGuest();
  const certificates = await getStudentCertificates();
  return <SiswaSertifikatClient certificates={certificates} />;
}
