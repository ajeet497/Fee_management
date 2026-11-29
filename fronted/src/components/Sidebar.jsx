
import { useEffect, useState } from "react";
import { NavLink, useNavigate } from "react-router-dom";
import {
  LayoutDashboard,
  Users,
  School,
  ClipboardList,
  CreditCard,
  Receipt,
  UserRound,
  LockKeyhole,
  LogOut,
  HelpCircle,
} from "lucide-react";

import styles from "./Sidebar.module.css";

const API_BASE_URL = (
  import.meta.env.VITE_API_URL ||
  `http://${window.location.hostname}:5000/api`
).replace(/\/$/, "");

function Sidebar({ sidebarOpen, onClose }) {
  const navigate = useNavigate();

  const [schoolName, setSchoolName] = useState("School Management");
  const [schoolLogo, setSchoolLogo] = useState("");

  // Load the saved school name and logo from the database.
  useEffect(() => {
    let active = true;

    const loadSchoolProfile = async () => {
      try {
        const token = sessionStorage.getItem("adminToken");

        if (!token) return;

        const response = await fetch(`${API_BASE_URL}/profile`, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${token}`,
          },
        });

        const result = await response.json().catch(() => ({}));

        if (!response.ok || result.success === false) {
          throw new Error("Unable to load school profile.");
        }

        const profile = result.data || {};

        if (active) {
          setSchoolName(
            profile.school_name || "School Management"
          );

          setSchoolLogo(profile.logo || "");
        }
      } catch (error) {
        console.error("Unable to load sidebar school profile:", error);
      }
    };

    // Load profile when the sidebar opens.
    loadSchoolProfile();

    // Reload immediately after School Profile is saved.
    window.addEventListener("schoolProfileUpdated", loadSchoolProfile);

    return () => {
      active = false;
      window.removeEventListener(
        "schoolProfileUpdated",
        loadSchoolProfile
      );
    };
  }, []);

  const menuItems = [
    { name: "Dashboard", path: "/dashboard", Icon: LayoutDashboard },
    { name: "Students", path: "/students", Icon: Users },
    { name: "Classes", path: "/classes", Icon: School },
    { name: "Fee Structure", path: "/fee-structure", Icon: ClipboardList },
    { name: "Payments", path: "/payments", Icon: CreditCard },
    { name: "Receipts", path: "/receipts", Icon: Receipt },
    { name: "Profile", path: "/profile", Icon: UserRound },
    { name: "Change Password", path: "/change-password", Icon: LockKeyhole },
  ];

  const getNavLinkClass = ({ isActive }) =>
    `${styles.navLink} ${isActive ? styles.active : ""}`;

  const handleNavigation = () => {
    if (onClose) onClose();
  };

  const handleLogout = () => {
    const confirmed = window.confirm(
      "Are you sure you want to log out?"
    );

    if (confirmed) {
      sessionStorage.removeItem("adminToken");
      sessionStorage.removeItem("adminProfile");

      if (onClose) onClose();

      navigate("/admin-login", { replace: true });
    }
  };

  return (
    <aside
      className={`${styles.sidebar} ${
        sidebarOpen ? styles.sidebarOpen : ""
      }`}
    >
      <div className={styles.brand}>
        <div className={styles.brandIcon}>
          {schoolLogo ? (
            <img
              src={schoolLogo}
              alt="School logo"
              style={{
                width: "100%",
                height: "100%",
                objectFit: "contain",
                borderRadius: "inherit",
              }}
            />
          ) : (
            schoolName.charAt(0).toUpperCase()
          )}
        </div>

        <div className={styles.brandText}>
          <h2>{schoolName}</h2>
          <span>ADMINISTRATION</span>
        </div>

        <button
          type="button"
          className={styles.mobileCloseButton}
          onClick={onClose}
          aria-label="Close sidebar"
        >
          ×
        </button>
      </div>

      <div className={styles.sectionLabel}>MAIN MENU</div>

      <nav className={styles.navigation}>
        {menuItems.map(({ name, path, Icon }) => (
          <NavLink
            key={path}
            to={path}
            end
            className={getNavLinkClass}
            onClick={handleNavigation}
          >
            <span className={styles.icon}>
              <Icon size={19} strokeWidth={1.8} />
            </span>

            <span className={styles.navText}>{name}</span>
          </NavLink>
        ))}
      </nav>

      <div className={styles.sidebarFooter}>
        <div className={styles.footerNote}>
          <div className={styles.footerIcon}>
            <HelpCircle size={19} />
          </div>

          <div>
            <strong>Need assistance?</strong>
            <span>Manage your school with ease.</span>
          </div>
        </div>

        <button
          type="button"
          className={styles.logout}
          onClick={handleLogout}
        >
          <span className={styles.logoutIcon}>
            <LogOut size={19} />
          </span>
          <span>Logout</span>
        </button>

        <div className={styles.sidebarVersion}>
          SCHOOL MANAGEMENT SYSTEM
        </div>
      </div>
    </aside>
  );
}

export default Sidebar;
