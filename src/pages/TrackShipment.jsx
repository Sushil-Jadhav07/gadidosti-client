import React, { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Search, Phone, Check, Truck, MapPin, Clock, AlertTriangle, Package, Hash, PackagePlus, PackageMinus, CheckCircle2, Star, Link2, Zap, Camera, ChevronLeft, ChevronRight, Wrench } from "lucide-react";
import StatusBadge from "../components/StatusBadge";
import BottomSheet from "../components/BottomSheet";
import ChatWindow from "../components/ChatWindow";
import TripChatFab from "../components/TripChatFab";
import MapView from "../components/MapView";
import HaltingTimer from "../components/HaltingTimer";
import PodGallery from "../components/PodGallery";
import RejectPodSheet from "../components/RejectPodSheet";
import { useAuth } from "../context/AuthContext";
import { useToast } from "../context/ToastContext";
import { api, getToken } from "../services/api";
import { adaptBooking, bookingRef, formatBookingStatus, TIMELINE_STEPS, shareTrackingLink } from "../utils";
import { useTripStatusSocket } from "../hooks/useTripStatusSocket";
import { useTruckLocationSocket } from "../hooks/useTruckLocationSocket";

// Friendly, non-technical phrasing for the tracking banner — never expose the raw enum value.
const INCIDENT_REASON_LABELS = {
  accident: "an accident",
  breakdown: "a vehicle breakdown",
  traffic_block: "a traffic block",
  medical: "a medical issue",
  other: "an issue",
};

const MECHANIC_STATUS_LABELS = {
  requested: "We're arranging a mechanic now.",
  mechanic_assigned: "A mechanic has been arranged and is on the way.",
  in_progress: "The mechanic is working on the vehicle.",
  resolved: "The issue has been resolved.",
};

// Statuses where the driver is actually en route and worth polling live position for —
// matches formatBookingStatus's labels (adaptBooking already converts the raw enum).
const LIVE_TRACKING_LABELS = ["Assigned", "En Route", "Picked Up", "In Transit"];
// While the driver is still on the way to pickup, the meaningful route is "truck's current
// position -> pickup" so the client can watch the truck actually approaching, not a static
// pickup -> drop line that never reflects where the truck really is yet.
const PRE_PICKUP_LABELS = ["Assigned", "En Route"];
// Once the cargo's actually been picked up, the meaningful route is "truck's current position
// -> drop", not the original pickup -> drop line (the truck's already left pickup by now).
const POST_PICKUP_LABELS = ["Picked Up", "In Transit"];
const TRACK_POLL_MS = 7000;
// Only redraw the live route once the truck has moved a meaningful distance — the Directions
// API would otherwise be re-queried every single 7s poll (a fresh object every render, even
// when the coordinates haven't meaningfully changed), which is wasteful for a leg that can run
// for a long time. 150m is small enough that the drawn route still tracks real progress.
const ROUTE_ORIGIN_UPDATE_THRESHOLD_M = 150;

const haversineMeters = (lat1, lng1, lat2, lng2) => {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
};

const formatEta = (minutes) => {
  if (minutes == null) return "Calculating...";
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h > 0 ? `${h}h ${m}min` : `${m}min`;
};

const formatDateTime = (value) => {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
};

export default function TrackShipment() {
  const { user } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const [searchId, setSearchId] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [activeBooking, setActiveBooking] = useState(null);
  // Every currently-ongoing booking (not just one) — lets a client with more than one shipment
  // in flight at once switch between them instead of only ever seeing whichever one happened to
  // be picked first. activeIndex is which of these activeBooking currently mirrors; slideDir
  // drives the direction of the switch animation, reset back to null right after it plays.
  const [liveBookings, setLiveBookings] = useState([]);
  const [activeIndex, setActiveIndex] = useState(0);
  const [slideDir, setSlideDir] = useState(null);
  const [incident, setIncident] = useState(null);
  const [tracking, setTracking] = useState(null);
  const [searching, setSearching] = useState(false);
  const [loading, setLoading] = useState(true);
  const [showChat, setShowChat] = useState(false);
  const [noBookingsYet, setNoBookingsYet] = useState(false);
  const [showRejectPodSheet, setShowRejectPodSheet] = useState(false);
  const [verifyingPod, setVerifyingPod] = useState(false);
  const [loadingPod, setLoadingPod] = useState(false);
  // Shown once the live socket push (below) actually catches a transition into "Delivered" —
  // not just because the booking happens to already be delivered on load, which would nudge for
  // a rating every time this page is revisited for an old delivered shipment.
  const [showRateNudge, setShowRateNudge] = useState(false);
  const [sharingTracking, setSharingTracking] = useState(false);
  const token = getToken();

  // Same share-link flow as BookingDetail.jsx's "Share Tracking" button — creates (or re-fetches)
  // a public share link for the active booking and hands it off via the native share sheet, or
  // copies it to the clipboard as a fallback.
  const handleShareTracking = async () => {
    if (sharingTracking || !activeBooking) return;
    setSharingTracking(true);
    try {
      const res = await api.post(`/api/bookings/${activeBooking.id}/track/share-link`, {}, token);
      if (!res?.success || !res.data?.shareUrl) throw new Error(res?.message || "Failed to create tracking link");
      const outcome = await shareTrackingLink({
        url: res.data.shareUrl,
        text: `Track ${bookingRef(activeBooking)} (${activeBooking.pickup || ""} → ${activeBooking.drop || ""})`,
      });
      if (outcome === "copied") toast.success("Tracking link copied to clipboard");
    } catch (err) {
      if (err?.name !== "AbortError") toast.error(err?.message || "Failed to share tracking link");
    } finally {
      setSharingTracking(false);
    }
  };

  // Applies a partial update to whichever booking is currently shown — both to activeBooking
  // itself and to its entry inside liveBookings, so switching away (via the </> nav) and back
  // doesn't lose it and re-show stale data until the next poll.
  const patchActiveBooking = (patch) => {
    setActiveBooking((current) => (current ? { ...current, ...patch } : current));
    setLiveBookings((current) => current.map((b) => (b.id === activeBooking?.id ? { ...b, ...patch } : b)));
  };

  // Same POD approve/reject flow as BookingDetail.jsx — duplicated here rather than shared since
  // each page keeps its own booking state (activeBooking vs. booking) and updates it locally on
  // success instead of a full re-fetch.
  const handleVerifyPod = async () => {
    if (!activeBooking?.tripId) return;
    setVerifyingPod(true);
    try {
      const res = await api.patch(`/api/trips/${activeBooking.tripId}/pod/verify`, {}, token);
      if (!res?.success) throw new Error(res?.message || "Failed to approve proof of delivery");
      patchActiveBooking({ podStatus: "verified" });
      toast.success("Proof of delivery approved");
    } catch (err) {
      toast.error(err?.message || "Failed to approve proof of delivery");
    } finally {
      setVerifyingPod(false);
    }
  };

  const handleRejectPod = async (reason) => {
    if (!activeBooking?.tripId) return;
    const res = await api.patch(`/api/trips/${activeBooking.tripId}/pod/reject`, { reason }, token);
    if (!res?.success) throw new Error(res?.message || "Failed to reject proof of delivery");
    patchActiveBooking({ podStatus: "rejected", podRejectionReason: reason });
    setShowRejectPodSheet(false);
    toast.success("Asked the driver to re-upload proof of delivery");
  };

  const viewProofOfDelivery = async () => {
    if (!activeBooking?.podUrl || loadingPod) return;
    setLoadingPod(true);
    try {
      const blobUrl = await api.getFileBlobUrl(activeBooking.podUrl, token);
      window.open(blobUrl, "_blank");
    } catch (err) {
      toast.error(err?.message || "Failed to load proof of delivery");
    } finally {
      setLoadingPod(false);
    }
  };

  useEffect(() => {
    const loadLatest = async () => {
      try {
        const response = await api.get("/api/bookings?limit=100", token);
        const list = response?.data?.bookings || response?.data || [];
        const live = list.filter((b) => ["assigned", "en_route_pickup", "picked_up", "in_transit"].includes(b.status)).map(adaptBooking);
        if (live.length > 0) {
          setLiveBookings(live);
          setActiveIndex(0);
          setActiveBooking(live[0]);
        } else if (list.length > 0) {
          // Nothing currently in flight — fall back to the most recent booking overall (e.g. a
          // just-delivered trip), same as before this supported more than one at a time.
          const fallback = adaptBooking(list[0]);
          setLiveBookings([fallback]);
          setActiveIndex(0);
          setActiveBooking(fallback);
        } else {
          setNoBookingsYet(true);
        }
      } catch {
        setNoBookingsYet(true);
      } finally {
        setLoading(false);
      }
    };

    loadLatest();
  }, [token]);

  // Booking list/search responses don't carry incident or live-location data — both only
  // come back from the dedicated tracking endpoint, polled every few seconds while the
  // shipment is actually en route (per the backend's own polling comment on that route).
  // refreshTick lets the trip-status-updated socket handler below force an immediate re-poll
  // (bumping it re-runs this effect, which calls poll() right away) instead of waiting out the
  // rest of the current 7s interval — the poll is still what actually supplies driverLat/
  // driverLng, since those come from a different backend source (the driver's live device
  // position) than the socket payload's trip-scoped location.
  const [refreshTick, setRefreshTick] = useState(0);
  useEffect(() => {
    if (!activeBooking?.id) {
      setIncident(null);
      setTracking(null);
      return;
    }
    let cancelled = false;
    const poll = async () => {
      try {
        const response = await api.get(`/api/bookings/${activeBooking.id}/track`, token);
        if (cancelled) return;
        const data = response?.data || {};
        setIncident(data.incident || null);
        setTracking({
          driverLat: data.driverLat,
          driverLng: data.driverLng,
          driverHeading: data.driverHeading,
          etaMinutes: data.etaMinutes,
          distanceRemainingKm: data.distanceRemainingKm,
          isTerminal: !!data.isTerminal,
          deliveredAt: data.deliveredAt,
          pickupOtp: data.pickupOtp,
          pickupOtpVerified: !!data.pickupOtpVerified,
        });
      } catch {
        if (!cancelled) setIncident(null);
      }
    };

    poll();
    const interval = LIVE_TRACKING_LABELS.includes(activeBooking.status) ? setInterval(poll, TRACK_POLL_MS) : null;
    return () => { cancelled = true; if (interval) clearInterval(interval); };
  }, [activeBooking?.id, activeBooking?.status, token, refreshTick]);

  // Live push — the moment ANY of the client's ongoing trips changes status (picked up,
  // delivered, etc.), this updates that booking's badge/timeline wherever it's held — in
  // liveBookings always, and in activeBooking too if it's the one currently shown — instead of
  // only ever reacting when it happens to match whichever trip is on screen. Without this, a
  // second/third in-flight trip sitting in the background (see the </> nav below) would show a
  // stale status the moment you switched to it, until the next full page load.
  useTripStatusSocket((trip) => {
    if (!trip?.bookingId) return;
    const newStatus = formatBookingStatus(trip.status);
    const isActiveTrip = trip.bookingId === activeBooking?.id;

    // Compared against the value already in the outer closure (kept fresh every render by
    // useTripStatusSocket's own ref — see that hook) so this only ever fires on the actual
    // transition, not on every push.
    if (isActiveTrip && activeBooking.status !== "Delivered" && newStatus === "Delivered") {
      toast.success("Delivery complete! Please rate your trip.");
      setShowRateNudge(true);
    }

    // currentStep drives the Shipment Timeline card below — without recomputing it here too,
    // the timeline stayed stuck on whatever step it loaded at while the status badge (which
    // reads `status` directly) kept updating live, the two visibly disagreeing on-screen. Same
    // lookup adaptBooking itself uses, so this can never compute a different step than a fresh
    // load of the same status would.
    const applyStatus = (b) => {
      if (!b || b.id !== trip.bookingId) return b;
      const newStep = Math.max(
        b.timeline.findIndex((step) => step === newStatus),
        TIMELINE_STEPS.findIndex((step) => step === newStatus),
        0
      );
      // Carried straight from the socket payload (same projectTrip shape the backend already
      // sends) — a driver-toggled overlay, independent of status/currentStep above, so it's
      // applied every time regardless of whether the status itself actually changed.
      return { ...b, status: newStatus, currentStep: newStep, underMaintenance: !!trip.underMaintenance, maintenanceSince: trip.maintenanceSince || null };
    };

    setLiveBookings((current) => current.map(applyStatus));
    setActiveBooking((current) => applyStatus(current));
    if (isActiveTrip) setRefreshTick((n) => n + 1);
  });

  // A fresh booking (new search, or the initial load) starts this nudge hidden again — it's
  // only ever meant to react to a live transition caught above, not linger from a previous one.
  useEffect(() => {
    setShowRateNudge(false);
  }, [activeBooking?.id]);

  // Primary path for the live truck marker while a trip is actually en route — updates
  // lat/lng/heading the instant a location ping lands, instead of waiting out the rest of the
  // 7s poll interval above. The poll (still running per the same LIVE_TRACKING_LABELS gate)
  // remains the fallback: if this socket is disconnected, `tracking` just keeps getting
  // refreshed from there instead, same as before this existed.
  useTruckLocationSocket(
    LIVE_TRACKING_LABELS.includes(activeBooking?.status) ? activeBooking?.truckId : null,
    ({ lat, lng, heading }) => {
      setTracking((current) =>
        current ? { ...current, driverLat: lat, driverLng: lng, driverHeading: heading } : current
      );
    }
  );

  // Throttled live route origin — the truck's own position becomes the route's origin any time
  // it's actually en route (both pre- and post-pickup), so the drawn path always shows where the
  // truck really is instead of a static pickup/drop line. See ROUTE_ORIGIN_UPDATE_THRESHOLD_M
  // above for why this only updates on real movement.
  const [liveRouteOrigin, setLiveRouteOrigin] = useState(null);
  useEffect(() => {
    if (!LIVE_TRACKING_LABELS.includes(activeBooking?.status) || tracking?.driverLat == null || tracking?.driverLng == null) {
      setLiveRouteOrigin(null);
      return;
    }
    const lat = Number(tracking.driverLat);
    const lng = Number(tracking.driverLng);
    setLiveRouteOrigin((current) => {
      if (!current || haversineMeters(current.lat, current.lng, lat, lng) >= ROUTE_ORIGIN_UPDATE_THRESHOLD_M) {
        return { lat, lng };
      }
      return current;
    });
  }, [activeBooking?.status, tracking?.driverLat, tracking?.driverLng]);

  const handleSearch = async () => {
    if (!searchId.trim()) return;
    setSearching(true);
    try {
      const query = searchId.trim();
      const response = await api.get(`/api/bookings/${query}`, token);
      setSearchQuery(query);
      setActiveBooking(adaptBooking(response.data?.booking));
    } catch {
      setSearchQuery(searchId.trim());
      setActiveBooking(null);
    } finally {
      setSearching(false);
    }
  };

  const handleKeyDown = (e) => {
    if (e.key === "Enter") handleSearch();
  };

  // </> navigation between simultaneously ongoing trips — searchQuery being set means a booking
  // was pulled up by manual search instead, so the nav stays hidden in that case (see the JSX
  // below) rather than trying to reconcile it with whichever index that search result would be.
  const goToTrip = (newIndex, direction) => {
    if (newIndex < 0 || newIndex >= liveBookings.length) return;
    setSlideDir(direction);
    setActiveIndex(newIndex);
    setActiveBooking(liveBookings[newIndex]);
  };
  const goPrevTrip = () => goToTrip(activeIndex - 1, "left");
  const goNextTrip = () => goToTrip(activeIndex + 1, "right");

  // Extra loading/unloading stops (Ola/Uber-style add-stop) between pickup and drop — empty
  // for the vast majority of bookings, which keeps the rail exactly as it always looked.
  const routeStops = (activeBooking?.stops || []).filter((s) => s.type === "loading" || s.type === "unloading");
  // Pre-pickup, the truck's route target is the pickup point itself (not drop) and the
  // loading/unloading stops don't apply yet — they only come into play once the cargo's on
  // board. See PRE_PICKUP_LABELS above.
  const isPrePickup = PRE_PICKUP_LABELS.includes(activeBooking?.status);

  return (
    <div className="p-4 md:p-8 animate-page-enter">
      {/* Search Bar */}
      <div className="flex gap-3 mb-6 md:mb-8 w-full max-w-xl">
        <div className="flex-1 flex items-center bg-white border border-neutral-200 rounded-lg px-4 py-3 shadow-card focus-within:border-primary focus-within:shadow-[0_0_0_3px_rgba(22,101,52,0.1)] transition-all">
          <Search className="w-4 h-4 text-neutral-300 mr-3 flex-shrink-0" />
          <input
            type="text"
            value={searchId}
            onChange={(e) => setSearchId(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="Enter Booking ID (e.g., BKG-202412-001)"
            className="flex-1 bg-transparent text-sm text-neutral-700 outline-none placeholder:text-neutral-300 min-w-0"
          />
        </div>
        <button
          onClick={handleSearch}
          disabled={searching}
          className="px-4 md:px-6 bg-primary rounded-lg text-white text-sm font-medium flex items-center gap-2 hover:bg-primary-dark transition-colors disabled:opacity-50 flex-shrink-0"
        >
          {searching ? (
            <span className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
          ) : (
            <Search className="w-4 h-4" />
          )}
          <span className="hidden sm:inline">Search</span>
        </button>
      </div>

      {/* Multi-trip nav — only ever shown for the live carousel, never over a manual search
          result (which stands alone, see handleSearch). Hidden entirely with 0-1 ongoing trips. */}
      {!searchQuery && liveBookings.length > 1 && (
        <div className="flex items-center gap-3 mb-5 w-full max-w-xl">
          <button
            onClick={goPrevTrip}
            disabled={activeIndex === 0}
            className="w-9 h-9 flex-shrink-0 flex items-center justify-center rounded-full bg-white border border-neutral-200 shadow-card text-neutral-500 hover:text-primary hover:border-primary/30 transition-colors disabled:opacity-30 disabled:pointer-events-none"
            aria-label="Previous shipment"
          >
            <ChevronLeft className="w-4 h-4" />
          </button>
          <div className="flex-1 flex items-center justify-center gap-1.5">
            {liveBookings.map((b, i) => (
              <button
                key={b.id}
                onClick={() => goToTrip(i, i > activeIndex ? "right" : "left")}
                className={`h-1.5 rounded-full transition-all ${i === activeIndex ? "w-6 bg-primary" : "w-1.5 bg-neutral-200 hover:bg-neutral-300"}`}
                aria-label={`Shipment ${i + 1} of ${liveBookings.length}`}
              />
            ))}
          </div>
          <span className="text-xs font-medium text-neutral-400 flex-shrink-0 tabular-nums">{activeIndex + 1} / {liveBookings.length}</span>
          <button
            onClick={goNextTrip}
            disabled={activeIndex === liveBookings.length - 1}
            className="w-9 h-9 flex-shrink-0 flex items-center justify-center rounded-full bg-white border border-neutral-200 shadow-card text-neutral-500 hover:text-primary hover:border-primary/30 transition-colors disabled:opacity-30 disabled:pointer-events-none"
            aria-label="Next shipment"
          >
            <ChevronRight className="w-4 h-4" />
          </button>
        </div>
      )}

      {loading ? (
        <div className="flex flex-col items-center justify-center py-24 md:py-32 bg-white rounded-xl shadow-card">
          <span className="w-8 h-8 border-2 border-primary/20 border-t-primary rounded-full animate-spin mb-3" />
          <p className="text-sm text-neutral-400">Loading your shipments...</p>
        </div>
      ) : activeBooking ? (
        <div
          key={activeBooking.id}
          className={slideDir === "right" ? "animate-trip-slide-in-right" : slideDir === "left" ? "animate-trip-slide-in-left" : ""}
          onAnimationEnd={() => setSlideDir(null)}
        >
          {showRateNudge && (
            <div className="bg-primary-50 border border-primary/20 rounded-xl p-4 mb-5 flex items-center justify-between gap-3 flex-wrap">
              <div className="flex items-center gap-3">
                <div className="w-9 h-9 rounded-full bg-white flex items-center justify-center flex-shrink-0 shadow-card">
                  <Star className="w-4 h-4 text-warning" />
                </div>
                <p className="text-sm text-neutral-700">Your shipment was delivered — let us know how it went.</p>
              </div>
              <button
                onClick={() => navigate(`/bookings/${activeBooking.id}`)}
                className="text-xs font-semibold text-primary hover:underline flex-shrink-0"
              >
                Rate this trip →
              </button>
            </div>
          )}
          {incident && (
            <div className="bg-orange-50 border border-yellow-200 rounded-xl p-4 mb-5 flex items-start gap-3">
              <div className="w-9 h-9 rounded-full bg-white flex items-center justify-center flex-shrink-0 shadow-card">
                <AlertTriangle className="w-5 h-5 text-warning" />
              </div>
              <div>
                <p className="text-sm font-semibold text-neutral-800">
                  Your driver reported {INCIDENT_REASON_LABELS[incident.reason] || "an issue"} and support has been notified.
                </p>
                <p className="text-xs text-neutral-500 mt-0.5">
                  {incident.reason === "breakdown" && incident.mechanicStatus
                    ? MECHANIC_STATUS_LABELS[incident.mechanicStatus] || "We're arranging a solution and will keep you updated."
                    : "We're arranging a solution and will keep you updated."}
                </p>
              </div>
            </div>
          )}
          {/* Pickup verification code — shown persistently (not behind a reveal/click) from the
              moment a driver's assigned until they verify it, per the whole point of it: the
              client should never have to go looking for it, they read it out loud to the
              driver on arrival. Doesn't expire on its own (see backend's trip.controller.js). */}
          {tracking?.pickupOtp && !tracking.pickupOtpVerified && (
            <div className="bg-primary-50 border border-primary/20 rounded-xl p-4 mb-5 flex items-center justify-between gap-3 flex-wrap">
              <div>
                <p className="text-xs font-semibold text-primary uppercase tracking-wide mb-1">Pickup Code</p>
                <p className="text-sm text-neutral-600">Share this with your driver when they arrive to confirm pickup.</p>
              </div>
              <p className="font-poppins font-bold text-3xl text-primary tracking-[0.2em]">{tracking.pickupOtp}</p>
            </div>
          )}
          {tracking?.pickupOtpVerified && (
            <div className="bg-green-50 border border-green-200 rounded-xl px-4 py-3 mb-5 flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-success flex-shrink-0" />
              <p className="text-sm text-neutral-600">Pickup verified with your code.</p>
            </div>
          )}
          {/* Free-halting-window countdown / overage / final-charge readout — see
              HaltingTimer.jsx. Renders nothing at all for a non-eligible booking, a trip that
              hasn't started, or a delivered trip with no overage charge. */}
          <HaltingTimer booking={activeBooking} className="mb-5" />
          <div className="grid grid-cols-1 lg:grid-cols-5 gap-5 md:gap-6">
          {/* Left Panel */}
          <div className="lg:col-span-2 space-y-4 md:space-y-5">
            {/* Booking Summary Card */}
            <div className="bg-white rounded-xl shadow-card p-5">
              {/* Ref + actions on their own row — kept separate from the address rail below so
                  long real addresses (not short city names) never squeeze this row unevenly. */}
              <div className="flex items-center justify-between gap-2 mb-4">
                <p className="text-xs text-neutral-400 font-medium">{bookingRef(activeBooking)}</p>
                <div className="flex items-center gap-2">
                  <button
                    onClick={handleShareTracking}
                    disabled={sharingTracking}
                    title="Share tracking link"
                    className="w-7 h-7 rounded-full bg-neutral-50 flex items-center justify-center text-neutral-400 hover:text-primary hover:bg-primary-50 transition-colors disabled:opacity-50"
                  >
                    <Link2 className="w-3.5 h-3.5" />
                  </button>
                  {activeBooking.isExpress && (
                    <span title="Express Delivery" className="w-6 h-6 rounded-full bg-primary/10 text-primary flex items-center justify-center flex-shrink-0">
                      <Zap className="w-3.5 h-3.5" />
                    </span>
                  )}
                  <StatusBadge status={activeBooking.status} />
                </div>
              </div>

              {activeBooking.underMaintenance && (
                <div className="mb-4 bg-orange-50 border border-orange-200 rounded-xl p-3 flex items-start gap-2.5">
                  <Wrench className="w-4 h-4 text-orange-600 mt-0.5 flex-shrink-0" />
                  <div>
                    <p className="text-xs font-bold text-orange-800">Shipment Under Maintenance</p>
                    <p className="text-xs text-orange-700 mt-0.5">
                      Your driver has marked this shipment under maintenance
                      {activeBooking.maintenanceSince ? ` since ${new Date(activeBooking.maintenanceSince).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" })}` : ""}.
                      We'll update you once it's back on the way.
                    </p>
                  </div>
                </div>
              )}

              {/* Route rail — pickup, any extra loading/unloading stops, then drop, each on its
                  own full-width line so a long real street address always wraps cleanly instead
                  of squeezing two columns of text into one row. */}
              <div className="flex gap-3 pb-4 border-b border-neutral-50">
                <div className="flex flex-col items-center pt-1 flex-shrink-0 w-4">
                  <span className="w-3 h-3 rounded-full bg-primary ring-[3px] ring-primary/20 flex-shrink-0" />
                  <span className="flex-1 w-0 border-l-2 border-dashed border-neutral-200 my-1.5" />
                  {routeStops.map((_, i) => (
                    <span key={i} className="flex flex-col items-center flex-shrink-0">
                      <span className="w-2.5 h-2.5 rounded-full bg-amber-400 flex-shrink-0" />
                      <span className="flex-1 w-0 border-l-2 border-dashed border-neutral-200 my-1.5" />
                    </span>
                  ))}
                  <MapPin className="w-4 h-4 text-success flex-shrink-0" fill="currentColor" fillOpacity={0.15} />
                </div>
                <div className="flex-1 min-w-0 space-y-3">
                  <p className="font-poppins font-semibold text-sm text-neutral-800">{activeBooking.pickup}</p>
                  {routeStops.map((stop, i) => {
                    const StopIcon = stop.type === "loading" ? PackagePlus : PackageMinus;
                    return (
                      <p key={i} className="text-sm text-neutral-600 flex items-center gap-1.5">
                        <StopIcon className="w-3.5 h-3.5 text-amber-500 flex-shrink-0" />
                        {stop.location}
                        {stop.status === "done" && <CheckCircle2 className="w-3.5 h-3.5 text-success flex-shrink-0" />}
                      </p>
                    );
                  })}
                  <p className="font-poppins font-semibold text-sm text-neutral-800">{activeBooking.drop}</p>
                </div>
              </div>

              {/* Truck Info */}
              {activeBooking.truckReg && (
                <div className="flex items-center justify-between py-3 border-t border-neutral-50">
                  <div className="flex items-center gap-2">
                    <div className="w-8 h-8 rounded-lg bg-primary-50 flex items-center justify-center">
                      <Truck className="w-4 h-4 text-primary" />
                    </div>
                    <span className="text-sm font-medium text-neutral-700">{activeBooking.truckReg}</span>
                  </div>
                  <span className="text-xs font-medium bg-primary-50 text-primary px-2.5 py-1 rounded-full">
                    {activeBooking.truckType}
                  </span>
                </div>
              )}

              {/* Driver Info */}
              {/* Backend always returns a driver object ({name: null, phone: null} before assignment) —
                  check for an actual name, not just object presence, or this crashes on .split(" "). */}
              {activeBooking.driver?.name && (
                <div className="flex items-center justify-between py-3 border-t border-neutral-50">
                  <div className="flex items-center gap-3">
                    <div className="w-9 h-9 rounded-full bg-primary/10 flex items-center justify-center flex-shrink-0">
                      <span className="text-xs font-bold text-primary">
                        {activeBooking.driver.name.split(" ").map((n) => n[0]).join("")}
                      </span>
                    </div>
                    <div>
                      <p className="text-sm font-semibold text-neutral-700">{activeBooking.driver.name}</p>
                      <p className="text-xs text-neutral-400">{activeBooking.driver.phone}</p>
                    </div>
                  </div>
                  <a
                    href={`tel:${activeBooking.driver.phone}`}
                    className="w-9 h-9 rounded-full bg-success flex items-center justify-center shadow-glow-green hover:opacity-90 transition-opacity"
                  >
                    <Phone className="w-4 h-4 text-white" />
                  </a>
                </div>
              )}
            </div>

            {/* Status Timeline — horizontal */}
            <div className="bg-white rounded-xl shadow-card p-5">
              <h3 className="font-poppins font-semibold text-base text-neutral-800 mb-4">Shipment Timeline</h3>
              {(() => {
                const visibleSteps = TIMELINE_STEPS.map((step, index) => ({ step, index }))
                  .filter(({ index }) => index <= Math.min(activeBooking.currentStep + 1, TIMELINE_STEPS.length - 1));

                return (
                  <>
                    <div className="flex items-start overflow-x-auto no-scrollbar pb-1">
                      {visibleSteps.map(({ step, index }, i) => {
                        const isCompleted = index < activeBooking.currentStep;
                        const isCurrent = index === activeBooking.currentStep;
                        const isLast = i === visibleSteps.length - 1;

                        return (
                          <div key={step} className={`flex items-center ${isLast ? "" : "flex-1"} min-w-[70px]`}>
                            <div className="flex flex-col items-center flex-shrink-0">
                              <div
                                className={`w-6 h-6 rounded-full flex items-center justify-center flex-shrink-0 ${
                                  isCompleted
                                    ? "bg-success"
                                    : isCurrent
                                    ? "bg-primary ring-4 ring-primary/15"
                                    : "border-2 border-neutral-200 bg-white"
                                }`}
                              >
                                {isCompleted && <Check className="w-3.5 h-3.5 text-white" strokeWidth={3} />}
                                {isCurrent && <div className="w-2.5 h-2.5 rounded-full bg-white animate-pulse" />}
                              </div>
                              <span
                                className={`text-[11px] mt-1.5 text-center whitespace-nowrap ${
                                  isCompleted ? "text-success font-medium" : isCurrent ? "text-primary font-semibold" : "text-neutral-300"
                                }`}
                              >
                                {step}
                              </span>
                            </div>
                            {!isLast && (
                              <div className={`flex-1 h-0.5 mx-1 mb-4 ${isCompleted ? "bg-success" : "bg-neutral-100"}`} />
                            )}
                          </div>
                        );
                      })}
                    </div>
                    {activeBooking.currentStep < TIMELINE_STEPS.length && (
                      <p className="text-[11px] text-neutral-400 mt-3">
                        Current Status: <span className="font-medium text-primary">{TIMELINE_STEPS[activeBooking.currentStep]}</span>
                      </p>
                    )}
                  </>
                );
              })()}
            </div>

            {/* Proof of Delivery — same gallery + approve/reject flow as BookingDetail.jsx,
                surfaced here too so it doesn't only show up after navigating away from tracking. */}
            {activeBooking.podMedia?.length > 0 ? (
              <div className="bg-white rounded-xl shadow-card p-4">
                <p className="text-sm font-medium text-neutral-700 mb-2.5 flex items-center gap-2">
                  <Camera className="w-4 h-4 text-primary" /> Proof of Delivery
                </p>
                <PodGallery media={activeBooking.podMedia} token={token} />

                {activeBooking.podStatus === "pending_verification" && (
                  <div className="mt-3 pt-3 border-t border-neutral-100">
                    <p className="text-xs text-neutral-500 mb-2.5">Does this look right? Approve to let the driver close out the trip, or reject to ask for new photos.</p>
                    <div className="flex gap-2">
                      <button
                        onClick={handleVerifyPod}
                        disabled={verifyingPod}
                        className="flex-1 py-2 bg-success text-white rounded-lg text-sm font-medium hover:opacity-90 transition-opacity disabled:opacity-60"
                      >
                        {verifyingPod ? "Approving..." : "Approve"}
                      </button>
                      <button
                        onClick={() => setShowRejectPodSheet(true)}
                        disabled={verifyingPod}
                        className="flex-1 py-2 bg-white border border-neutral-200 rounded-lg text-sm font-medium text-neutral-700 hover:bg-neutral-50 transition-colors disabled:opacity-60"
                      >
                        Reject
                      </button>
                    </div>
                  </div>
                )}
                {activeBooking.podStatus === "verified" && (
                  <p className="mt-3 pt-3 border-t border-neutral-100 flex items-center gap-1.5 text-xs font-medium text-success">
                    <Check className="w-3.5 h-3.5" /> Approved
                  </p>
                )}
                {activeBooking.podStatus === "rejected" && (
                  <p className="mt-3 pt-3 border-t border-neutral-100 text-xs text-neutral-500">
                    You asked the driver to re-upload{activeBooking.podRejectionReason ? `: "${activeBooking.podRejectionReason}"` : "."} Waiting for new photos.
                  </p>
                )}
              </div>
            ) : activeBooking.podUrl && (
              <button
                onClick={viewProofOfDelivery}
                disabled={loadingPod}
                className="w-full flex items-center gap-2.5 bg-white shadow-card rounded-xl p-4 hover:bg-neutral-50 transition-colors disabled:opacity-60"
              >
                <div className="w-8 h-8 rounded-lg bg-primary-50 text-primary flex items-center justify-center flex-shrink-0">
                  <Camera className="w-4 h-4" />
                </div>
                <span className="text-sm font-medium text-neutral-700">{loadingPod ? "Loading..." : "View Proof of Delivery"}</span>
              </button>
            )}

            {/* Quick Stats */}
            <div className="grid grid-cols-2 gap-3">
              <div className="bg-white rounded-xl shadow-card p-4">
                <p className="text-[11px] text-neutral-400 mb-1">Weight</p>
                <p className="font-poppins font-bold text-lg text-neutral-800">
                  {activeBooking.weight} {activeBooking.weightUnit}
                </p>
              </div>
              <div className="bg-white rounded-xl shadow-card p-4">
                <p className="text-[11px] text-neutral-400 mb-1">Amount</p>
                <p className="font-poppins font-bold text-lg text-primary">
                  ₹{activeBooking.amount.toLocaleString("en-IN")}
                </p>
              </div>
            </div>
          </div>

          {/* Map Panel */}
          <div className="lg:col-span-3">
            <div className="bg-white rounded-xl shadow-card overflow-hidden h-full min-h-[300px] md:min-h-[400px] lg:min-h-[500px] relative">
              <MapView
                routes={[{
                  id: activeBooking.id,
                  origin: liveRouteOrigin
                    ? liveRouteOrigin
                    : activeBooking.pickupLat != null && activeBooking.pickupLng != null
                    ? { lat: Number(activeBooking.pickupLat), lng: Number(activeBooking.pickupLng) }
                    : activeBooking.pickup,
                  destination: isPrePickup && activeBooking.pickupLat != null && activeBooking.pickupLng != null
                    ? { lat: Number(activeBooking.pickupLat), lng: Number(activeBooking.pickupLng) }
                    : activeBooking.dropLat != null && activeBooking.dropLng != null
                    ? { lat: Number(activeBooking.dropLat), lng: Number(activeBooking.dropLng) }
                    : activeBooking.drop,
                  originLabel: liveRouteOrigin ? "Your truck" : activeBooking.pickup,
                  destinationLabel: isPrePickup ? activeBooking.pickup : activeBooking.drop,
                  // Loading/unloading stops only apply once the cargo's picked up — while the
                  // truck's still headed to pickup there's nothing to route through yet.
                  waypoints: isPrePickup ? [] : routeStops
                    .filter((s) => s.lat != null && s.lng != null)
                    .map((s) => ({ location: { lat: Number(s.lat), lng: Number(s.lng) }, stopover: true })),
                }]}
                markers={[
                  ...(tracking?.driverLat != null && tracking?.driverLng != null ? [{
                    id: "truck",
                    position: { lat: Number(tracking.driverLat), lng: Number(tracking.driverLng) },
                    truckCategory: activeBooking.truckCategory || "medium",
                    heading: tracking.driverHeading,
                    iconSize: 44,
                    title: tracking.isTerminal ? "Delivered here" : "Your truck",
                  }] : []),
                  // The drop pin would otherwise disappear while pre-pickup, since the route
                  // itself only spans truck -> pickup during that phase — keep it visible for
                  // context on where the truck's headed after pickup.
                  ...(isPrePickup && activeBooking.dropLat != null && activeBooking.dropLng != null ? [{
                    id: "drop-pin",
                    position: { lat: Number(activeBooking.dropLat), lng: Number(activeBooking.dropLng) },
                    color: "green",
                    title: activeBooking.drop,
                  }] : []),
                  // Numbered stop markers between pickup/drop, matching the rail's order.
                  ...routeStops
                    .filter((s) => s.lat != null && s.lng != null)
                    .map((s, i) => ({
                      id: `stop-${i}`,
                      position: { lat: Number(s.lat), lng: Number(s.lng) },
                      color: "yellow",
                      label: String(i + 1),
                      title: s.location,
                    })),
                ]}
                height="100%"
                className="absolute inset-0"
              />

              {/* Live / Delivered chip */}
              {tracking?.isTerminal ? (
                <div className="absolute top-4 left-4 z-10 bg-secondary text-white text-xs font-semibold px-3 py-1.5 rounded-full flex items-center gap-1.5 shadow-lg pointer-events-none">
                  <Check className="w-3 h-3" strokeWidth={3} />
                  Delivered
                </div>
              ) : (
                <div className="absolute top-4 left-4 z-10 bg-success text-white text-xs font-semibold px-3 py-1.5 rounded-full flex items-center gap-1.5 shadow-lg pointer-events-none">
                  <span className="w-2 h-2 rounded-full bg-white animate-green-pulse" />
                  Live Tracking
                </div>
              )}

              {/* Booking ID chip */}
              <div className="absolute top-4 right-4 z-10 bg-white/90 backdrop-blur-md border border-white/60 rounded-xl px-3 py-2 shadow-lg flex items-center gap-2 pointer-events-none">
                <div className="w-7 h-7 rounded-full bg-primary/10 flex items-center justify-center flex-shrink-0">
                  <Hash className="w-3.5 h-3.5 text-primary" />
                </div>
                <div>
                  <p className="text-[10px] text-neutral-400 uppercase tracking-wide leading-none mb-0.5">Tracking</p>
                  <p className="text-xs font-semibold text-neutral-700 leading-none">{bookingRef(activeBooking)}</p>
                </div>
              </div>

              {/* ETA / Delivered-at Chip */}
              <div className="absolute bottom-5 right-5 z-10 bg-white/90 backdrop-blur-md border border-white/60 rounded-xl px-4 md:px-5 py-3 shadow-lg flex items-center gap-3 pointer-events-none">
                <div className="w-9 h-9 rounded-full bg-primary/10 flex items-center justify-center flex-shrink-0">
                  {tracking?.isTerminal ? <Check className="w-5 h-5 text-primary" strokeWidth={3} /> : <Clock className="w-5 h-5 text-primary" />}
                </div>
                <div>
                  <p className="text-[10px] text-neutral-400 uppercase tracking-wide leading-none mb-1">
                    {tracking?.isTerminal ? "Delivered At" : "Estimated Arrival"}
                  </p>
                  <p className="font-poppins font-bold text-base text-neutral-800 leading-none">
                    {tracking?.isTerminal ? (formatDateTime(tracking.deliveredAt) || "—") : formatEta(tracking?.etaMinutes)}
                  </p>
                </div>
              </div>

              {/* Material info chip */}
              <div className="absolute bottom-5 left-5 z-10 bg-white/90 backdrop-blur-md border border-white/60 rounded-xl px-3 py-2 shadow-lg flex items-center gap-2 pointer-events-none">
                <div className="w-7 h-7 rounded-full bg-primary/10 flex items-center justify-center flex-shrink-0">
                  <Package className="w-3.5 h-3.5 text-primary" />
                </div>
                <div>
                  <p className="text-[10px] text-neutral-400 uppercase tracking-wide leading-none mb-0.5">Cargo</p>
                  <p className="text-xs font-semibold text-neutral-700 leading-none">{activeBooking.material}</p>
                  <p className="text-[10px] text-neutral-400 mt-0.5">{activeBooking.weight} {activeBooking.weightUnit}</p>
                </div>
              </div>
            </div>
          </div>
          </div>
        </div>
      ) : (
        <div className="flex flex-col items-center justify-center py-24 md:py-32 bg-white rounded-xl shadow-card">
          <MapPin className="w-16 h-16 text-neutral-200 mb-4" />
          <h3 className="font-poppins font-semibold text-lg text-neutral-500 mb-1">
            {noBookingsYet && !searchQuery ? "No shipments to track yet" : "Booking not found"}
          </h3>
          <p className="text-sm text-neutral-400 text-center px-4">
            {noBookingsYet && !searchQuery
              ? "Book a truck to start tracking your shipments here."
              : `No booking found with ID "${searchQuery}". Please check and try again.`}
          </p>
        </div>
      )}

      {activeBooking && <TripChatFab bookingId={activeBooking.id} onClick={() => setShowChat(true)} />}

      <BottomSheet isOpen={showChat} onClose={() => setShowChat(false)}>
        {activeBooking && (
          <div>
            <h3 className="font-poppins font-semibold text-lg text-neutral-800 mb-3">Chat &mdash; {bookingRef(activeBooking)}</h3>
            <ChatWindow bookingId={activeBooking.id} currentUserId={user?.id} />
          </div>
        )}
      </BottomSheet>

      <BottomSheet isOpen={showRejectPodSheet} onClose={() => setShowRejectPodSheet(false)}>
        <RejectPodSheet onSubmit={handleRejectPod} onCancel={() => setShowRejectPodSheet(false)} />
      </BottomSheet>
    </div>
  );
}
