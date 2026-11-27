"use client";

import { useEffect, useRef, useState } from "react";

import type { CarData, CarsData, Position, Positions, State } from "@/types/state.type";
import type { MessageInitial, MessageUpdate } from "@/types/message.type";

import { inflate } from "@/lib/inflate";
import { utcToLocalMs } from "@/lib/utcToLocalMs";

import { useSettingsStore } from "@/stores/useSettingsStore";

import { useBuffer } from "@/hooks/useBuffer";
import { useStatefulBuffer } from "@/hooks/useStatefulBuffer";

const UPDATE_MS = 200;
const POS_UPDATE_MS = 100;
const LIVE_POSITION_BUFFER_MS = 1100;

const interpolatePositions = (current: Positions, next: Positions | null, t: number): Positions => {
	if (!next || t <= 0) return current;
	if (t >= 1) return next;

	const result: Positions = {};
	for (const driverNr of Object.keys(current)) {
		const cur = current[driverNr];
		const nxt = next[driverNr];
		if (
			cur &&
			nxt &&
			cur.Status === nxt.Status &&
			typeof cur.X === "number" &&
			typeof cur.Y === "number" &&
			typeof nxt.X === "number" &&
			typeof nxt.Y === "number"
		) {
			result[driverNr] = {
				...cur,
				X: cur.X + (nxt.X - cur.X) * t,
				Y: cur.Y + (nxt.Y - cur.Y) * t,
			};
		} else {
			result[driverNr] = cur;
		}
	}
	return result;
};

type Props = {
	updateState: (state: State) => void;
	updatePosition: (pos: Positions) => void;
	updateCarData: (car: CarsData) => void;
};

export const useDataEngine = ({ updateState, updatePosition, updateCarData }: Props) => {
	const buffers = {
		ExtrapolatedClock: useStatefulBuffer(),
		TopThree: useStatefulBuffer(),
		TimingStats: useStatefulBuffer(),
		TimingAppData: useStatefulBuffer(),
		WeatherData: useStatefulBuffer(),
		TrackStatus: useStatefulBuffer(),
		SessionStatus: useStatefulBuffer(),
		DriverList: useStatefulBuffer(),
		RaceControlMessages: useStatefulBuffer(),
		SessionInfo: useStatefulBuffer(),
		SessionData: useStatefulBuffer(),
		LapCount: useStatefulBuffer(),
		TimingData: useStatefulBuffer(),
		TeamRadio: useStatefulBuffer(),
		ChampionshipPrediction: useStatefulBuffer(),
	};

	const carBuffer = useBuffer<CarsData>();
	const posBuffer = useBuffer<Positions>();

	const [maxDelay, setMaxDelay] = useState<number>(0);

	const delayRef = useRef<number>(0);

	useSettingsStore.subscribe(
		(state) => state.delay,
		(delay) => (delayRef.current = delay),
		{ fireImmediately: true },
	);

	const intervalRef = useRef<NodeJS.Timeout | null>(null);
	const posIntervalRef = useRef<NodeJS.Timeout | null>(null);
	const posClockOffsetRef = useRef<number | null>(null);

	const updatePosClockOffset = (newestServerTimestampMs: number) => {
		if (!Number.isFinite(newestServerTimestampMs) || newestServerTimestampMs <= 0) return;
		const sampleOffset = Date.now() - newestServerTimestampMs;
		posClockOffsetRef.current =
			posClockOffsetRef.current === null ? sampleOffset : posClockOffsetRef.current * 0.8 + sampleOffset * 0.2;
	};

	const handleInitial = ({ CarDataZ: carZ, PositionZ: posZ, ...initial }: MessageInitial) => {
		updateState(initial);

		Object.keys(buffers).forEach((key) => {
			const data = initial[key as keyof typeof initial];
			const buffer = buffers[key as keyof typeof buffers];
			if (data) buffer.push(data);
		});

		if (carZ) {
			const carData = inflate<CarData>(carZ);
			updateCarData(carData.Entries[0].Cars);

			for (const entry of carData.Entries) {
				carBuffer.pushTimed(entry.Cars, utcToLocalMs(entry.Utc));
			}
		}

		if (posZ) {
			const position = inflate<Position>(posZ);
			if (position.Position.length > 0) {
				updatePosition(position.Position[0].Entries);

				for (const entry of position.Position) {
					posBuffer.pushTimed(entry.Entries, utcToLocalMs(entry.Timestamp));
				}

				const newestEntry = position.Position[position.Position.length - 1];
				updatePosClockOffset(utcToLocalMs(newestEntry.Timestamp));
			}
		}
	};

	const handleUpdate = ({ CarDataZ: carZ, PositionZ: posZ, ...update }: MessageUpdate) => {
		Object.keys(buffers).forEach((key) => {
			const data = update[key as keyof typeof update];
			const buffer = buffers[key as keyof typeof buffers];
			if (data) buffer.push(data);
		});

		if (carZ) {
			const carData = inflate<CarData>(carZ);
			for (const entry of carData.Entries) {
				carBuffer.pushTimed(entry.Cars, utcToLocalMs(entry.Utc));
			}
		}

		if (posZ) {
			const position = inflate<Position>(posZ);
			if (position.Position.length > 0) {
				for (const entry of position.Position) {
					posBuffer.pushTimed(entry.Entries, utcToLocalMs(entry.Timestamp));
				}

				const newestEntry = position.Position[position.Position.length - 1];
				updatePosClockOffset(utcToLocalMs(newestEntry.Timestamp));
			}
		}
	};

	const handleCurrentState = () => {
		const delay = delayRef.current;

		if (delay === 0) {
			const newStateFrame: Record<string, State[keyof State]> = {};

			Object.keys(buffers).forEach((key) => {
				const buffer = buffers[key as keyof typeof buffers];
				const latest = buffer.latest() as State[keyof State];
				if (latest) newStateFrame[key] = latest;
			});

			updateState(newStateFrame);

			const carFrame = carBuffer.latest();
			if (carFrame) updateCarData(carFrame);
		} else {
			const delayedTimestamp = Date.now() - delay * 1000;
			const newStateFrame: Record<string, State[keyof State]> = {};

			Object.keys(buffers).forEach((key) => {
				const buffer = buffers[key as keyof typeof buffers];
				const delayed = buffer.delayed(delayedTimestamp) as State[keyof State];

				if (delayed) newStateFrame[key] = delayed;

				setTimeout(() => buffer.cleanup(delayedTimestamp), 0);
			});

			updateState(newStateFrame);

			const carFrame = carBuffer.delayed(delayedTimestamp);
			if (carFrame) {
				updateCarData(carFrame);
				setTimeout(() => carBuffer.cleanup(delayedTimestamp), 0);
			}

			const posFrame = posBuffer.delayed(delayedTimestamp);
			if (posFrame) {
				updatePosition(posFrame);
				setTimeout(() => posBuffer.cleanup(delayedTimestamp), 0);
			}
		}

		const maxDelay = Math.min(
			...Object.values(buffers)
				.map((buffer) => buffer.maxDelay())
				.filter((delay) => delay > 0),
			// carBuffer.maxDelay(),
			// posBuffer.maxDelay(),
		);

		setMaxDelay(maxDelay);
	};

	const handleLivePositions = () => {
		if (delayRef.current !== 0) return;

		const clockOffset = posClockOffsetRef.current ?? 0;
		const playbackTimestamp = Date.now() - clockOffset - LIVE_POSITION_BUFFER_MS;
		const match = posBuffer.delayedWithNext(playbackTimestamp);

		if (match) {
			const { current, next } = match;
			const span = next ? next.timestamp - current.timestamp : 0;
			const t = span > 0 ? Math.min(Math.max((playbackTimestamp - current.timestamp) / span, 0), 1) : 0;
			updatePosition(interpolatePositions(current.data, next?.data ?? null, t));
			setTimeout(() => posBuffer.cleanup(playbackTimestamp), 0);
		} else {
			const latestPos = posBuffer.latest();
			if (latestPos) updatePosition(latestPos);
		}
	};

	useEffect(() => {
		intervalRef.current = setInterval(handleCurrentState, UPDATE_MS);
		posIntervalRef.current = setInterval(handleLivePositions, POS_UPDATE_MS);
		return () => {
			if (intervalRef.current) clearInterval(intervalRef.current);
			if (posIntervalRef.current) clearInterval(posIntervalRef.current);
		};
		// TODO investigate if this might have performance issues
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	return {
		handleUpdate,
		handleInitial,
		maxDelay,
	};
};
