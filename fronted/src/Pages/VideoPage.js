import React, { useEffect, useRef, useState, useCallback } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { io } from "socket.io-client";
import "./VideoPage.css";

const VideoPage = () => {
  const location = useLocation();
  const navigate = useNavigate();

  const roomId =
    location.state?.roomId ||
    new URLSearchParams(location.search).get("roomId");

  const localVideoRef    = useRef(null);
  const remoteVideoRef   = useRef(null);
  const remoteStreamRef  = useRef(null); // buffers stream if video el not ready yet
  const peerConnectionRef = useRef(null);
  const socketRef        = useRef(null);
  const localStreamRef   = useRef(null);
  const pendingCandidates = useRef([]);

  const [status, setStatus]       = useState("Connecting...");
  const [isMuted, setIsMuted]     = useState(false);
  const [isCamOff, setIsCamOff]   = useState(false);
  const [remoteJoined, setRemoteJoined] = useState(false);

  const ICE_SERVERS = {
    iceServers: [
      { urls: "stun:stun.l.google.com:19302" },
      { urls: "stun:stun1.l.google.com:19302" },
      { urls: "stun:stun2.l.google.com:19302" },
    ],
  };

  /* ─────────────────────────────────────────────────────────
   * CRITICAL FIX A — callback ref for remote <video>
   * Runs every time the element mounts. If ontrack already fired
   * and stored a stream in remoteStreamRef, attach it immediately.
   * ───────────────────────────────────────────────────────── */
  const remoteVideoCallbackRef = useCallback((node) => {
    remoteVideoRef.current = node;
    if (node && remoteStreamRef.current) {
      node.srcObject = remoteStreamRef.current;
      node.play().catch(() => {});
    }
  }, []);

  /* ─────────────────────────────────────────────────────────
   * CRITICAL FIX B — always store stream in ref AND in element
   * so whichever one is ready first, both end up connected.
   * ───────────────────────────────────────────────────────── */
  const attachRemoteStream = useCallback((stream) => {
    remoteStreamRef.current = stream;
    if (remoteVideoRef.current) {
      remoteVideoRef.current.srcObject = stream;
      remoteVideoRef.current.play().catch(() => {});
    }
    setRemoteJoined(true);
    setStatus("Connected ✓");
  }, []);

  /* ─────────────────────────────────────────────────────────
   * Create RTCPeerConnection
   * ───────────────────────────────────────────────────────── */
  const createPeerConnection = useCallback(() => {
    if (peerConnectionRef.current) {
      peerConnectionRef.current.close();
    }

    const pc = new RTCPeerConnection(ICE_SERVERS);
    peerConnectionRef.current = pc;

    /* Add local tracks so the remote side receives our audio+video */
    if (localStreamRef.current) {
      localStreamRef.current.getTracks().forEach((track) => {
        pc.addTrack(track, localStreamRef.current);
      });
    }

    /* ── CRITICAL FIX C: ontrack ──
     * event.streams[0] is the remote MediaStream containing BOTH
     * audio and video tracks. Attach it via attachRemoteStream so
     * it works even if the <video> element hasn't mounted yet.
     * NEVER mark the remote <video> as muted — that silences audio. */
    pc.ontrack = (event) => {
      console.log("✅ ontrack fired | tracks:", event.track.kind);
      let stream;
      if (event.streams && event.streams[0]) {
        stream = event.streams[0];
      } else {
        /* Safety fallback: wrap the loose track in a new stream */
        stream = new MediaStream();
        stream.addTrack(event.track);
      }
      attachRemoteStream(stream);
    };

    /* Forward our ICE candidates to the peer via the server */
    pc.onicecandidate = (event) => {
      if (event.candidate && socketRef.current) {
        socketRef.current.emit("ice-candidate", {
          roomId,
          candidate: event.candidate,
        });
      }
    };

    pc.onconnectionstatechange = () => {
      console.log("🔗 Connection state:", pc.connectionState);
      if (pc.connectionState === "connected") {
        setStatus("Connected ✓");
      }
      if (pc.connectionState === "disconnected" || pc.connectionState === "failed") {
        setStatus("Peer disconnected");
        setRemoteJoined(false);
        remoteStreamRef.current = null;
        if (remoteVideoRef.current) remoteVideoRef.current.srcObject = null;
      }
    };

    return pc;
  }, [roomId, attachRemoteStream]);

  /* Flush buffered ICE candidates after remote description is set */
  const flushCandidates = async (pc) => {
    for (const c of pendingCandidates.current) {
      await pc.addIceCandidate(new RTCIceCandidate(c)).catch(console.warn);
    }
    pendingCandidates.current = [];
  };

  const createOffer = useCallback(async () => {
    const pc = createPeerConnection();
    /* offerToReceiveAudio/Video ensures we get remote tracks back */
    const offer = await pc.createOffer({
      offerToReceiveAudio: true,
      offerToReceiveVideo: true,
    });
    await pc.setLocalDescription(offer);
    socketRef.current.emit("offer", { roomId, offer });
    console.log("📤 Offer sent");
  }, [createPeerConnection, roomId]);

  const createAnswer = useCallback(async (offer) => {
    const pc = createPeerConnection();
    await pc.setRemoteDescription(new RTCSessionDescription(offer));
    await flushCandidates(pc);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    socketRef.current.emit("answer", { roomId, answer });
    console.log("📤 Answer sent");
  }, [createPeerConnection, roomId]);

  /* ─────────────────────────────────────────────────────────
   * Main effect — connect socket, start camera, register events
   * ───────────────────────────────────────────────────────── */
  useEffect(() => {
    if (!roomId) {
      navigate("/video");
      return;
    }

    const socket = io("http://localhost:5000", {
      transports: ["websocket", "polling"],
    });
    socketRef.current = socket;

    const startMedia = async () => {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: true,
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        });
        localStreamRef.current = stream;
        if (localVideoRef.current) {
          localVideoRef.current.srcObject = stream;
        }
        socket.emit("joinRoom", roomId);
        setStatus("Waiting for peer...");
        console.log("🎥 Local media ready, joined room:", roomId);
      } catch (err) {
        setStatus("❌ Camera/mic denied — check browser permissions");
        console.error(err);
      }
    };

    startMedia();

    /* Server tells caller (first peer) that second peer has joined */
    socket.on("roomReady", async () => {
      console.log("📣 roomReady — I am the caller");
      setStatus("Peer joined! Connecting...");
      await createOffer();
    });

    /* Callee receives offer and responds with answer */
    socket.on("offer", async ({ offer }) => {
      console.log("📥 Offer received");
      setStatus("Connecting...");
      await createAnswer(offer);
    });

    /* Caller receives answer — set remote description */
    socket.on("answer", async ({ answer }) => {
      console.log("📥 Answer received");
      const pc = peerConnectionRef.current;
      if (pc && pc.signalingState !== "stable") {
        await pc.setRemoteDescription(new RTCSessionDescription(answer));
        await flushCandidates(pc);
      }
    });

    /* ICE candidates — buffer if remote description not set yet */
    socket.on("ice-candidate", async ({ candidate }) => {
      const pc = peerConnectionRef.current;
      if (pc && pc.remoteDescription && pc.remoteDescription.type) {
        await pc.addIceCandidate(new RTCIceCandidate(candidate)).catch(console.warn);
      } else {
        pendingCandidates.current.push(candidate);
      }
    });

    socket.on("peerLeft", () => {
      console.log("👋 Peer left");
      setStatus("Peer disconnected");
      setRemoteJoined(false);
      remoteStreamRef.current = null;
      if (remoteVideoRef.current) remoteVideoRef.current.srcObject = null;
    });

    return () => {
      localStreamRef.current?.getTracks().forEach((t) => t.stop());
      peerConnectionRef.current?.close();
      socket.disconnect();
    };
  }, [roomId, navigate, createOffer, createAnswer]);

  /* Controls */
  const toggleMute = () => {
    localStreamRef.current?.getAudioTracks().forEach((t) => {
      t.enabled = !t.enabled;
    });
    setIsMuted((prev) => !prev);
  };

  const toggleCam = () => {
    localStreamRef.current?.getVideoTracks().forEach((t) => {
      t.enabled = !t.enabled;
    });
    setIsCamOff((prev) => !prev);
  };

  const endCall = () => {
    localStreamRef.current?.getTracks().forEach((t) => t.stop());
    peerConnectionRef.current?.close();
    socketRef.current?.emit("leaveRoom", roomId);
    socketRef.current?.disconnect();
    navigate("/video");
  };

  return (
    <div className="vp-container">
      <div className="vp-header">
        <div className="vp-room-badge">
          <span className={`vp-dot ${status.includes("✓") ? "green" : ""}`} />
          Room: <strong>{roomId?.slice(0, 8)}…</strong>
        </div>
        <div className={`vp-status ${status.includes("✓") ? "connected" : ""}`}>
          {status}
        </div>
      </div>

      <div className={`vp-stage ${remoteJoined ? "dual" : "solo"}`}>

        {/* ── Remote video — NEVER add muted here, audio must pass through ── */}
        <div className="vp-video-wrap remote">
          <video
            ref={remoteVideoCallbackRef}
            autoPlay
            playsInline
            className="vp-video"
          />
          {!remoteJoined && (
            <div className="vp-placeholder">
              <div className="vp-avatar">👤</div>
              <p>Waiting for peer to join…</p>
            </div>
          )}
          <span className="vp-label">Remote</span>
        </div>

        {/* ── Local video — muted to prevent echo ── */}
        <div className="vp-video-wrap local">
          <video
            ref={localVideoRef}
            autoPlay
            playsInline
            muted
            className="vp-video"
          />
          {isCamOff && (
            <div className="vp-cam-off">
              <span>📷</span>
              <p>Camera off</p>
            </div>
          )}
          <span className="vp-label">You</span>
        </div>
      </div>

      <div className="vp-controls">
        <button className={`vp-btn ${isMuted ? "active" : ""}`} onClick={toggleMute}>
          {isMuted ? "🔇" : "🎙️"}
          <span>{isMuted ? "Unmute" : "Mute"}</span>
        </button>

        <button className={`vp-btn ${isCamOff ? "active" : ""}`} onClick={toggleCam}>
          {isCamOff ? "📷" : "📹"}
          <span>{isCamOff ? "Cam On" : "Cam Off"}</span>
        </button>

        <button className="vp-btn end" onClick={endCall}>
          📵
          <span>End Call</span>
        </button>
      </div>
    </div>
  );
};

export default VideoPage;