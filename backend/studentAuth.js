const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const nodemailer = require("nodemailer");
const { db } = require("./db");

const router = express.Router();

const MIN_PASSWORD_LENGTH = 8;
const OTP_TTL_MINUTES = 10;
const OTP_MAX_ATTEMPTS = 5;
const OTP_RESEND_WAIT_SECONDS = 60;
const JWT_SECRET = process.env.STUDENT_JWT_SECRET;

if (!JWT_SECRET || JWT_SECRET.length < 32) {
  throw new Error("A strong STUDENT_JWT_SECRET is required in backend/.env");
}

// ==========================================
// EMAIL CONFIGURATION (BREVO SMTP)
// ==========================================

const smtpHost = process.env.BREVO_SMTP_HOST;
const smtpPort = Number(process.env.BREVO_SMTP_PORT || 587);
const smtpUser = process.env.BREVO_SMTP_USER;
const smtpPass = process.env.BREVO_SMTP_PASS;
const senderEmail = process.env.BREVO_SENDER_EMAIL;

const mailer =
  smtpHost && smtpUser && smtpPass && senderEmail
    ? nodemailer.createTransport({
        host: smtpHost,
        port: smtpPort,
        secure: smtpPort === 465,
        auth: {
          user: smtpUser,
          pass: smtpPass,
        },
        connectionTimeout: 15000,
        greetingTimeout: 15000,
        socketTimeout: 20000,
      })
    : null;

// ==========================================
// CUSTOM ERROR HANDLER
// ==========================================

class AppError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

function handleError(res, error, label) {
  if (error instanceof AppError) {
    return res.status(error.statusCode).json({ message: error.message });
  }

  console.error(`${label}:`, error.message);
  return res.status(500).json({
    message: "Something went wrong. Please try again later.",
  });
}

// ==========================================
// VALIDATION HELPERS
// ==========================================

function normalizeAdmissionNumber(value) {
  return String(value || "").trim();
}

function normalizeEmail(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function isValidEmail(value) {
  return (
    typeof value === "string" &&
    value.length <= 255 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
  );
}

function validatePassword(password) {
  return (
    typeof password === "string" &&
    password.length >= MIN_PASSWORD_LENGTH &&
    Buffer.byteLength(password, "utf8") <= 72
  );
}

function hashOtp(otp) {
  return crypto.createHash("sha256").update(otp).digest("hex");
}

function createOtp() {
  return String(crypto.randomInt(100000, 1000000));
}

function genericOtpResponse(res) {
  return res.json({
    message:
      "If the student details are eligible, an OTP will be sent to the registered email address.",
  });
}

// ==========================================
// EMAIL TRANSPORT
// ==========================================

async function sendStudentOtpEmail(email, otp, purpose) {
  if (!mailer) {
    throw new Error("Brevo SMTP is not configured.");
  }

  const action =
    purpose === "signup" ? "complete your student registration" : "reset your student portal password";

  await mailer.sendMail({
    from: senderEmail,
    to: email,
    subject: "Your Student Portal Verification Code",
    text:
      `Your OTP to ${action} is ${otp}.\n\n` +
      `This code expires in ${OTP_TTL_MINUTES} minutes. ` +
      "Do not share this code with anyone. If you did not request this code, you can ignore this email.",
    html: `
      <div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;padding:24px;color:#222">
        <h2 style="margin-bottom:12px">Student Portal Verification</h2>
        <p>Use this verification code to ${action}:</p>
        <div style="font-size:30px;font-weight:bold;letter-spacing:8px;padding:16px;background:#f3f4f6;text-align:center;border-radius:8px">
          ${otp}
        </div>
        <p>This code expires in ${OTP_TTL_MINUTES} minutes.</p>
        <p style="color:#666;font-size:13px">Do not share this code with anyone. If you did not request it, ignore this email.</p>
      </div>
    `,
  });
}

// ==========================================
// SCHOOL / STUDENT LOOKUP
// ==========================================

// Admission numbers are school-specific. Registration/reset therefore
// require admission number + the email already stored on the student row.
// If the same pair exists in more than one active school, fail safely.
async function findUniqueStudentByAdmissionAndEmail(admissionNumber, email) {
  const [rows] = await db.execute(
    `SELECT
       s.id,
       s.school_id,
       s.admission_number,
       s.student_name,
       s.password_hash,
       s.class_id,
       s.email,
       sc.school_code
     FROM students AS s
     INNER JOIN schools AS sc ON sc.id = s.school_id
     WHERE s.admission_number = ?
       AND LOWER(TRIM(s.email)) = ?
       AND sc.status = 'active'
     LIMIT 2`,
    [admissionNumber, email]
  );

  return rows.length === 1 ? rows[0] : null;
}

// ==========================================
// OTP REQUEST / STORAGE
// ==========================================

async function requestStudentOtp({ admissionNumber, email, purpose }) {
  if (!mailer) {
    throw new AppError(
      "Email service is not configured. Please contact the school administrator.",
      503
    );
  }

  const student = await findUniqueStudentByAdmissionAndEmail(
    admissionNumber,
    email
  );

  // Do not reveal whether a student, admission number, or email exists.
  if (!student) return;

  if (purpose === "signup" && student.password_hash) return;
  if (purpose === "reset_password" && !student.password_hash) return;

  const [recentRows] = await db.execute(
    `SELECT id, created_at
     FROM student_otp_verifications
     WHERE student_id = ? AND purpose = ? AND used_at IS NULL
     ORDER BY id DESC
     LIMIT 1`,
    [student.id, purpose]
  );

  if (recentRows.length) {
    const createdAt = new Date(recentRows[0].created_at).getTime();
    const elapsedSeconds = (Date.now() - createdAt) / 1000;

    if (Number.isFinite(elapsedSeconds) && elapsedSeconds < OTP_RESEND_WAIT_SECONDS) {
      return;
    }
  }

  const otp = createOtp();
  const otpHash = hashOtp(otp);

  // Only the newest active OTP for this student and purpose remains valid.
  await db.execute(
    `UPDATE student_otp_verifications
     SET used_at = CURRENT_TIMESTAMP
     WHERE student_id = ? AND purpose = ? AND used_at IS NULL`,
    [student.id, purpose]
  );

  const [insertResult] = await db.execute(
    `INSERT INTO student_otp_verifications
       (student_id, purpose, otp_hash, expires_at, attempts)
     VALUES (?, ?, ?, DATE_ADD(CURRENT_TIMESTAMP, INTERVAL ? MINUTE), 0)`,
    [student.id, purpose, otpHash, OTP_TTL_MINUTES]
  );

  try {
    await sendStudentOtpEmail(email, otp, purpose);
  } catch (error) {
    await db.execute(
      `UPDATE student_otp_verifications
       SET used_at = CURRENT_TIMESTAMP
       WHERE id = ? AND student_id = ?`,
      [insertResult.insertId, student.id]
    );
    console.error("Student OTP email error:", error.message);
    throw new AppError(
      "Unable to send the verification email right now. Please try again later.",
      503
    );
  }
}

// ==========================================
// OTP VERIFICATION + PASSWORD UPDATE
// ==========================================

async function verifyOtpAndSetPassword({
  admissionNumber,
  email,
  otp,
  password,
  purpose,
}) {
  if (!/^\d{6}$/.test(otp)) {
    throw new AppError("Enter the valid 6-digit OTP.");
  }

  if (!validatePassword(password)) {
    throw new AppError(
      "Password must contain at least 8 characters and no more than 72 UTF-8 bytes."
    );
  }

  const student = await findUniqueStudentByAdmissionAndEmail(
    admissionNumber,
    email
  );

  if (!student) {
    throw new AppError(
      "The verification could not be completed. Request a new OTP.",
      400
    );
  }

  const connection = await db.getConnection();
  let transactionOpen = false;

  try {
    await connection.beginTransaction();
    transactionOpen = true;

    const [otpRows] = await connection.execute(
      `SELECT id, otp_hash, expires_at, attempts
       FROM student_otp_verifications
       WHERE student_id = ?
         AND purpose = ?
         AND used_at IS NULL
       ORDER BY id DESC
       LIMIT 1
       FOR UPDATE`,
      [student.id, purpose]
    );

    if (!otpRows.length) {
      await connection.commit();
      transactionOpen = false;
      throw new AppError(
        "OTP is invalid or expired. Please request a new one.",
        400
      );
    }

    const otpRecord = otpRows[0];

    if (Number(otpRecord.attempts) >= OTP_MAX_ATTEMPTS) {
      await connection.execute(
        `UPDATE student_otp_verifications
         SET used_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        [otpRecord.id]
      );
      await connection.commit();
      transactionOpen = false;
      throw new AppError(
        "Too many incorrect attempts. Please request a new OTP.",
        429
      );
    }

    const expiryTime = new Date(otpRecord.expires_at).getTime();

    if (!Number.isFinite(expiryTime) || expiryTime <= Date.now()) {
      await connection.execute(
        `UPDATE student_otp_verifications
         SET used_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        [otpRecord.id]
      );
      await connection.commit();
      transactionOpen = false;
      throw new AppError("OTP has expired. Please request a new one.", 400);
    }

    if (hashOtp(otp) !== otpRecord.otp_hash) {
      await connection.execute(
        `UPDATE student_otp_verifications
         SET attempts = attempts + 1,
             used_at = CASE
               WHEN attempts + 1 >= ? THEN CURRENT_TIMESTAMP
               ELSE used_at
             END
         WHERE id = ?`,
        [OTP_MAX_ATTEMPTS, otpRecord.id]
      );
      await connection.commit();
      transactionOpen = false;
      throw new AppError(
        "Incorrect OTP. Please check the code and try again.",
        400
      );
    }

    if (purpose === "signup" && student.password_hash) {
      await connection.commit();
      transactionOpen = false;
      throw new AppError(
        "This student account is already registered. Please log in.",
        409
      );
    }

    if (purpose === "reset_password" && !student.password_hash) {
      await connection.commit();
      transactionOpen = false;
      throw new AppError(
        "This student account has not been registered yet.",
        400
      );
    }

    const passwordHash = await bcrypt.hash(password, 12);

    await connection.execute(
      `UPDATE students
       SET password_hash = ?
       WHERE id = ? AND school_id = ?`,
      [passwordHash, student.id, student.school_id]
    );

    await connection.execute(
      `UPDATE student_otp_verifications
       SET used_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [otpRecord.id]
    );

    await connection.commit();
    transactionOpen = false;
    return student;
  } catch (error) {
    if (transactionOpen) {
      await connection.rollback().catch(() => {});
    }
    throw error;
  } finally {
    connection.release();
  }
}

// ==========================================
// STUDENT JWT
// ==========================================

function createStudentToken(student) {
  return jwt.sign(
    {
      studentId: student.id,
      admissionNumber: student.admission_number,
      schoolId: student.school_id,
      role: "student",
    },
    JWT_SECRET,
    { expiresIn: "8h" }
  );
}

// ==========================================
// STUDENT AUTHENTICATION MIDDLEWARE
// ==========================================

async function authenticateStudent(req, res, next) {
  const authHeader = req.headers.authorization || "";

  if (!authHeader.startsWith("Bearer ")) {
    return res.status(401).json({
      message: "Student authentication required.",
    });
  }

  try {
    const decoded = jwt.verify(authHeader.substring(7), JWT_SECRET);

    if (
      decoded.role !== "student" ||
      !Number.isSafeInteger(Number(decoded.studentId)) ||
      Number(decoded.studentId) <= 0 ||
      !Number.isSafeInteger(Number(decoded.schoolId)) ||
      Number(decoded.schoolId) <= 0 ||
      !decoded.admissionNumber
    ) {
      return res.status(403).json({ message: "Access denied." });
    }

    const [rows] = await db.execute(
      `SELECT s.id, s.school_id, s.admission_number
       FROM students s
       INNER JOIN schools sc ON sc.id = s.school_id
       WHERE s.id = ?
         AND s.school_id = ?
         AND s.admission_number = ?
         AND sc.status = 'active'
       LIMIT 1`,
      [
        Number(decoded.studentId),
        Number(decoded.schoolId),
        String(decoded.admissionNumber),
      ]
    );

    if (rows.length === 0) {
      return res.status(401).json({
        message:
          "Student account no longer exists or the school is inactive. Please contact the school.",
      });
    }

    req.student = {
      studentId: rows[0].id,
      schoolId: rows[0].school_id,
      admissionNumber: rows[0].admission_number,
      role: "student",
    };

    return next();
  } catch (error) {
    if (
      error.name === "JsonWebTokenError" ||
      error.name === "TokenExpiredError" ||
      error.name === "NotBeforeError"
    ) {
      return res.status(401).json({
        message: "Invalid or expired student token.",
      });
    }

    console.error("Student authentication error:", error.message);
    return res.status(500).json({
      message: "Unable to verify student authentication.",
    });
  }
}

// ==========================================
// 1. REQUEST SIGNUP OTP
// POST /api/student-auth/signup/request-otp
// Body: admissionNumber, email
// ==========================================

router.post("/signup/request-otp", async (req, res) => {
  try {
    const admissionNumber = normalizeAdmissionNumber(req.body?.admissionNumber);
    const email = normalizeEmail(req.body?.email);

    if (!admissionNumber || !isValidEmail(email)) {
      throw new AppError("Enter a valid admission number and email address.");
    }

    await requestStudentOtp({
      admissionNumber,
      email,
      purpose: "signup",
    });

    return genericOtpResponse(res);
  } catch (error) {
    return handleError(res, error, "Student signup OTP request error");
  }
});

// ==========================================
// 2. VERIFY SIGNUP OTP + CREATE PASSWORD
// POST /api/student-auth/signup/verify-otp
// Body: admissionNumber, email, otp, password
// ==========================================

router.post("/signup/verify-otp", async (req, res) => {
  try {
    const admissionNumber = normalizeAdmissionNumber(req.body?.admissionNumber);
    const email = normalizeEmail(req.body?.email);
    const otp = String(req.body?.otp || "").trim();
    const password = req.body?.password;

    if (!admissionNumber || !isValidEmail(email)) {
      throw new AppError("Enter a valid admission number and email address.");
    }

    const student = await verifyOtpAndSetPassword({
      admissionNumber,
      email,
      otp,
      password,
      purpose: "signup",
    });

    return res.json({
      message: "Student account created successfully. You can now log in.",
      student: {
        admissionNumber: student.admission_number,
        name: student.student_name,
      },
    });
  } catch (error) {
    return handleError(res, error, "Student signup verification error");
  }
});

// ==========================================
// 3. STUDENT LOGIN
// POST /api/student-auth/login
// Body: admissionNumber, password
//
// Admission numbers are school-specific. Search all active
// schools and authenticate only when exactly one password match
// exists. Never select an arbitrary duplicate admission number.
// ==========================================

router.post("/login", async (req, res) => {
  try {
    const admissionNumber = normalizeAdmissionNumber(req.body?.admissionNumber);
    const password = req.body?.password;

    if (!admissionNumber || typeof password !== "string" || !password) {
      throw new AppError("Admission number and password are required.");
    }

    const [students] = await db.execute(
      `SELECT
         s.id,
         s.school_id,
         s.admission_number,
         s.student_name,
         s.password_hash,
         s.class_id,
         sc.school_code
       FROM students AS s
       INNER JOIN schools AS sc ON sc.id = s.school_id
       WHERE s.admission_number = ?
         AND sc.status = 'active'
         AND s.password_hash IS NOT NULL
`,
      [admissionNumber]
    );

    const matches = [];

    for (const student of students) {
      if (await bcrypt.compare(password, student.password_hash)) {
        matches.push(student);
        if (matches.length > 1) break;
      }
    }

    if (matches.length !== 1) {
      throw new AppError(
        "Invalid admission number or password. If you have not registered, create your student account first.",
        401
      );
    }

    const student = matches[0];
    const token = createStudentToken(student);

    return res.json({
      message: "Student login successful.",
      token,
      student: {
        id: student.id,
        admissionNumber: student.admission_number,
        name: student.student_name,
        classId: student.class_id,
        schoolCode: student.school_code,
      },
    });
  } catch (error) {
    return handleError(res, error, "Student login error");
  }
});

// ==========================================
// 4. REQUEST PASSWORD RESET OTP
// POST /api/student-auth/forgot-password/request-otp
// Body: admissionNumber, email
// ==========================================

router.post("/forgot-password/request-otp", async (req, res) => {
  try {
    const admissionNumber = normalizeAdmissionNumber(req.body?.admissionNumber);
    const email = normalizeEmail(req.body?.email);

    if (!admissionNumber || !isValidEmail(email)) {
      throw new AppError("Enter a valid admission number and email address.");
    }

    await requestStudentOtp({
      admissionNumber,
      email,
      purpose: "reset_password",
    });

    return genericOtpResponse(res);
  } catch (error) {
    return handleError(res, error, "Student password reset OTP request error");
  }
});

// ==========================================
// 5. VERIFY RESET OTP + SET NEW PASSWORD
// POST /api/student-auth/forgot-password/verify-otp
// Body: admissionNumber, email, otp, password
// ==========================================

router.post("/forgot-password/verify-otp", async (req, res) => {
  try {
    const admissionNumber = normalizeAdmissionNumber(req.body?.admissionNumber);
    const email = normalizeEmail(req.body?.email);
    const otp = String(req.body?.otp || "").trim();
    const password = req.body?.password;

    if (!admissionNumber || !isValidEmail(email)) {
      throw new AppError("Enter a valid admission number and email address.");
    }

    await verifyOtpAndSetPassword({
      admissionNumber,
      email,
      otp,
      password,
      purpose: "reset_password",
    });

    return res.json({
      message: "Password reset successfully. You can now log in.",
    });
  } catch (error) {
    return handleError(res, error, "Student password reset verification error");
  }
});

// ==========================================
// 6. GET LOGGED-IN STUDENT PROFILE
// GET /api/student-auth/me
// ==========================================

router.get("/me", authenticateStudent, async (req, res) => {
  try {
    const [rows] = await db.execute(
      `SELECT
         id,
         admission_number,
         student_name,
         father_name,
         mother_name,
         date_of_birth,
         gender,
         phone,
         email,
         address,
         class_id,
         admission_date,
         photo
       FROM students
       WHERE id = ? AND school_id = ?
       LIMIT 1`,
      [req.student.studentId, req.student.schoolId]
    );

    if (rows.length === 0) {
      throw new AppError("Student record not found.", 404);
    }

    return res.json({ student: rows[0] });
  } catch (error) {
    return handleError(res, error, "Student profile error");
  }
});

module.exports = {
  router,
  authenticateStudent,
};
