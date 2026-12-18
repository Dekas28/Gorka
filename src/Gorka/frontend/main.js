const GORKA_LANG = (typeof window !== 'undefined' && window.GORKA_LANG === 'ru') ? 'ru' : 'en';
// Picks the Russian or the English UI string (English is the default).
const TXT = (ru, en) => (GORKA_LANG === 'ru' ? ru : en);

const initialZoom = 20;
const earthCircumference = 40e6;
const metersToDegrees = 360 / earthCircumference;

var loggingEnabled = false;

/////////////////////
// map

const canvasRenderer = L.canvas();
const mapBounds = [[0, 0], [0.15, 0.15]];
const maxBounds = [[-0.02, -0.02], [0.17, 0.17]];
const map = L.map('map', {
	minZoom: 13,
	maxBounds: maxBounds,
	tap: false,
	zoomControl: false,
	boxZoom: false, // Shift+click is used to select route endpoints
	doubleClickZoom: false, // double-click zoom is disabled on purpose
	zoomSnap: 0.25, // smooth fractional zoom steps
	zoomDelta: 0.25,
	wheelPxPerZoomLevel: 180, // slower, smoother wheel zoom than the default 60
})
	.fitBounds(mapBounds);
map.createPane('gorkaDrawingsPane');
map.getPane('gorkaDrawingsPane').style.zIndex = '420';
map.createPane('gorkaObjectsPane');
map.getPane('gorkaObjectsPane').style.zIndex = '450';
L.control.scale().addTo(map);
new L.Control.ZoomHome({
	position: 'topleft',
	zoomInText: '<i class="fas fa-search-plus"></i>',
	zoomHomeText: '<i class="fas fa-user"></i>',
	zoomHomeTitle: 'Zoom to player(s)',
	zoomOutText: '<i class="fas fa-search-minus"></i>',
}).addTo(map);

let markerToFollow;
let lastCarClick = { carId: null, time: 0 };
map.addEventListener('mousedown', e => {
	const target = e.originalEvent && e.originalEvent.target;
	// Clicking a car must not stop/clear the selection before the click event
	// fires: re-rendering the car SVG between mousedown and mouseup would
	// swallow the second click of a double click.
	if (target && typeof target.closest === 'function' && target.closest('.car-overlay'))
		return;
	stopFollowing();
});

function setMarkerToFollow(marker) {
	markerToFollow = marker;
	map.panTo(marker.getBounds().getCenter());
}

function stopFollowing() {
	markerToFollow = undefined;
	setSelectedCar(null);
}

function zoomToAllPlayers() {
	const bounds = [];
	// Cant get bounds of the tooltip, so just get overlay
	playerMarkers.forEach(marker => { bounds.push(marker.overlay.getBounds()) });
	map.fitBounds(L.latLngBounds(bounds), { maxZoom: initialZoom });
}

map.addEventListener('zoomhome', () => {
	stopFollowing();
	zoomToAllPlayers();
});

/////////////////////
// settings

const THEME_STORAGE_KEY = 'gorka.theme';

function applyTheme(theme, persist) {
	const dark = theme !== 'light';
	const themeName = dark ? 'dark' : 'light';
	document.body.classList.toggle('theme-dark', dark);
	document.body.classList.toggle('theme-light', !dark);
	const mapElement = document.getElementById('map');
	if (mapElement !== null)
		mapElement.classList.toggle('dark', dark);
	const dropdown = document.getElementById('themeDropdown');
	if (dropdown !== null && dropdown.value !== themeName)
		dropdown.value = themeName;
	if (persist) {
		try {
			localStorage.setItem(THEME_STORAGE_KEY, themeName);
		} catch (error) {
			console.warn('Failed to save theme', error);
		}
	}
}

let initialTheme = 'dark';
try {
	initialTheme = localStorage.getItem(THEME_STORAGE_KEY) === 'light' ? 'light' : 'dark';
} catch (error) {
	console.warn('Failed to load theme', error);
}
applyTheme(initialTheme, false);
document.getElementById('themeDropdown')
	.addEventListener('change', e => {
		applyTheme(e.target.value, true);
	});

function getCarColorMode() {
	return document.getElementById('carColorDropdown').value;
}

document.getElementById('carColorDropdown')
	.addEventListener('input', () => {
		updateAllCarColors();
		updateJobListColors();
	});

document.getElementById('playerScalingCheckbox')
	.addEventListener('change', e => {
		playerScalingEnabled = e.target.checked;
		// immediately reapply bounds to all player markers
		playerMarkers.forEach(({ overlay, position }) => {
			overlay.setBounds(getPlayerOverlayBounds(position));
		});
	});

document.getElementById('playerNameCheckbox')
	.addEventListener('change', e => {
		playerTooltipEnabled = e.target.checked;
		// immediately toggle tooltip visibility for all player markers
		playerMarkers.forEach(({ playerLabel }) => {
			playerLabel.getElement().style.display = playerTooltipEnabled ? '' : 'none';
		});
	});

/////////////////////
// sidebar

const sidebar = L.control.sidebar({ autopan: true, container: 'sidebar' }).addTo(map);

const tablesort = new Tablesort(document.getElementById('carList'));
const carListBody = document.getElementById('carListBody');
const locoListBody = document.getElementById('locoListBody');

function createCarRow(carId) {
	const row = document.createElement('tr');
	row.setAttribute('id', `carList-${carId}`);
	row.classList.add('interactive');
	carListBody.append(row);
	updateCarRow(carId);
	row.addEventListener('click', _ => followCar(carId, false));
}

function removeCarRow(carId) {
	const row = document.getElementById(`carList-${carId}`);
	if (row)
		row.remove();
}

function updateCarRow(carId) {
	const row = document.getElementById(`carList-${carId}`);
	if (!row)
		return;
	const jobId = carJobIds.has(carId) ? carJobIds.get(carId) : '';
	const destinationYardId = allJobData.has(jobId) ? allJobData.get(jobId).destinationYardId : '';
	row.innerHTML = `<td>${carId}</td><td>${jobId}</td><td>${destinationYardId}</td>`;
	tablesort.refresh();
}

/////////////////////
// jobs

const CarsPerRow = 3;
const allJobData = new Map();
const carJobIds = new Map();
const jobListBody = document.getElementById('jobListBody');

// https://www.npmjs.com/package/string-hash
function stringHash(str) {
	let hash = 5381, i = str.length;
	while (i) {
		hash = (hash * 33) ^ str.charCodeAt(--i);
	}
	return hash >>> 0;
}

// http://vrl.cs.brown.edu/color
const carColors = [
	'#52ef99', '#c95e9f', '#b1e632', '#7574f5', '#799d10', '#fd3fbe', '#2cf52b', '#d130ff', '#21a708', '#fd2b31',
	'#3eeaef', '#ffc4de', '#069668', '#f9793b', '#5884c9', '#e5d75e', '#96ccfe', '#bb8801', '#6a8b7b', '#a8777c',
];

function colorByHashing(str) {
	return carColors[stringHash(str) % carColors.length];
}

function colorForJobDestination(jobId) {
	const jobData = allJobData.get(jobId);
	if (!jobData)
		return 'gray';
	return colorForYardId(jobData.destinationYardId);
}

function colorForJobType(jobId) {
	const segments = jobId.split('-');
	if (segments.length == 2)
		return 'cornflowerblue';
	const jobType = segments[1];
	switch (jobType) {
		case 'FH': return 'lightgreen';
		case 'LH': return 'khaki';
		case 'PC':
		case 'PE': return 'cornflowerblue';
		case 'PR': return 'mediumpurple';
		case 'SL':
		case 'SU': return 'lightcoral';
	}
}

function colorForJobId(jobId) {
	switch (getCarColorMode()) {
		case 'jobId': return colorByHashing(jobId);
		case 'carType':
		case 'jobType': return colorForJobType(jobId);
		case 'destination': return colorForJobDestination(jobId);
	}
}

function yardIdForTrack(trackId) {
	return trackId.split('-')[0];
}

function jobMatchesFilter(jobId, jobData) {
	const testText = document.getElementById('jobSearchText').value.toUpperCase();
	const activeOnly = document.getElementById('jobActiveOnly').checked;
	function taskFields(task) { return [task.startTrack, task.destinationTrack].concat(task.cars); }
	const fields = [jobId].concat(jobData.tasks.flatMap(taskFields));
	return fields.some(field => field.includes(testText)) && (!activeOnly || jobData.isActive);
}

function jobElem(jobId, jobData) {
	function replaceHyphens(s) { return s.replaceAll('-', '\u2011'); }

	const tbody = document.createElement('tbody');
	tbody.setAttribute('id', `jobList-${jobId}`);

	let row = document.createElement('tr');
	const jobIdCell = document.createElement('th');
	jobIdCell.setAttribute('colspan', CarsPerRow);
	jobIdCell.classList.add("jobList-jobHeader");
	jobIdCell.style.background = colorForJobId(jobId);

	const headerTop = document.createElement('div');
	headerTop.classList.add('jobList-headerTop');
	const jobTitle = document.createElement('span');
	jobTitle.classList.add('jobList-jobTitle');
	jobTitle.textContent = jobId;
	headerTop.appendChild(jobTitle);

	if (jobData.isActive === true) {
		const completeButton = document.createElement('button');
		completeButton.classList.add('jobList-acceptButton');
		completeButton.textContent = TXT('Сдать', 'Complete');
		completeButton.title = `Complete job ${jobId}`;
		completeButton.addEventListener('click', event => {
			event.stopPropagation();
			completeJob(jobId, completeButton);
		});
		headerTop.appendChild(completeButton);
	} else {
		const acceptButton = document.createElement('button');
		acceptButton.classList.add('jobList-acceptButton');
		acceptButton.textContent = TXT('Принять', 'Accept');
		acceptButton.title = `Accept job ${jobId}`;
		acceptButton.addEventListener('click', event => {
			event.stopPropagation();
			acceptJob(jobId, acceptButton);
		});
		headerTop.appendChild(acceptButton);
	}

	jobIdCell.appendChild(headerTop);

	if (jobData.requiredLicenses.length > 0) {
		const jobLicensesDiv = document.createElement('div');
		jobLicensesDiv.classList.add('jobList-licenses');
		for (const license of jobData.requiredLicenses) {
			jobLicensesDiv.innerHTML += `<span class="jobList-license"><div class="jobList-licenseBackground"></div><img src="res/licenses.${license}.png" title="${license}"></span>`;
		}
		jobIdCell.appendChild(jobLicensesDiv);
	}

	row.appendChild(jobIdCell);
	tbody.appendChild(row);

	row = document.createElement('tr');
	jobMassCell = document.createElement('th');
	jobMassCell.textContent = `${jobData.mass.toFixed(0)} t`;
	jobLengthCell = document.createElement('th');
	jobLengthCell.textContent = `${jobData.length.toFixed(0)} m`;
	jobPaymentCell = document.createElement('th');
	jobPaymentCell.textContent =
		new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 })
			.format(jobData.basePayment);
	row.append(jobMassCell, jobLengthCell, jobPaymentCell);
	tbody.appendChild(row);

	jobData.tasks.forEach(task => {
		row = document.createElement('tr');
		const startTrackCell = document.createElement('th');
		startTrackCell.classList.add('interactive');
		startTrackCell.textContent = replaceHyphens(task.startTrack);
		startTrackCell.style.background = colorForYardId(yardIdForTrack(task.startTrack));
		startTrackCell.addEventListener('click', () => scrollToTrack(task.startTrack));
		row.appendChild(startTrackCell);

		const arrowCell = document.createElement('th');
		arrowCell.textContent = "\u279C";
		arrowCell.classList.add('jobList-trackSeparator');
		row.appendChild(arrowCell);

		const destinationTrackCell = document.createElement('th');
		destinationTrackCell.classList.add('interactive');
		destinationTrackCell.textContent = replaceHyphens(task.destinationTrack);
		destinationTrackCell.style.background = colorForYardId(yardIdForTrack(task.destinationTrack));
		destinationTrackCell.addEventListener('click', () => scrollToTrack(task.destinationTrack));
		row.appendChild(destinationTrackCell);

		for (let carIndex = 0; carIndex < task.cars.length; carIndex++) {
			if (carIndex % CarsPerRow == 0) {
				tbody.appendChild(row);
				row = document.createElement('tr');
			}
			const carId = task.cars[carIndex];
			const carCell = document.createElement('td');
			carCell.classList.add(`jobList-carCell-${carId}`);
			carCell.classList.add('interactive');
			carCell.textContent = carId;
			carCell.addEventListener('click', () => followCar(carId, false));
			row.appendChild(carCell);
		}
		if (row.children.length < CarsPerRow)
			// add filler cells
			for (let i = 0; i < CarsPerRow - (task.cars.length % CarsPerRow); i++)
				row.appendChild(document.createElement('td'));
		tbody.appendChild(row);
	});

	return tbody;
}

function translateJobError(message) {
	switch (message) {
		case 'job not found': return TXT('заказ не найден', 'job not found');
		case 'job validator is disabled': return TXT('валидатор заказов отключён', 'job validator is disabled');
		case 'job validator is busy': return TXT('валидатор заказов занят, попробуйте ещё раз', 'job validator is busy, try again');
		case 'too many active jobs': return TXT('достигнут лимит активных заказов', 'active job limit reached');
		case 'missing required license': return TXT('нет нужной лицензии', 'missing required license');
		case 'job cannot be taken due to debt': return TXT('нельзя брать заказы из-за долга', 'cannot take jobs due to debt');
		case 'job is not finished': return TXT('заказ ещё не выполнен', 'job is not finished');
		case 'job validator not found': return TXT('валидатор заказов не найден', 'job validator not found');
		case 'job was not accepted by the validator': return TXT('валидатор не принял заказ', 'job was not accepted by the validator');
		case 'internal error': return TXT('внутренняя ошибка', 'internal error');
	}
	if (message.startsWith('job is not finished: '))
		return TXT('заказ ещё не выполнен: ', 'job is not finished: ') + message.slice('job is not finished: '.length);
	if (message.startsWith('job is not in progress'))
		return TXT('заказ не в работе', 'job is not in progress');
	if (message.startsWith('job is already '))
		return TXT('заказ уже недоступен', 'job is no longer available');
	return message;
}

function acceptJob(jobId, button) {
	button.disabled = true;
	const originalText = button.textContent;
	button.textContent = '…';

	const url = new URL('/job/accept', location);
	url.searchParams.set('job', jobId);

	fetch(url, { method: 'POST' })
		.then(async response => {
			if (response.ok) {
				button.textContent = TXT('Принято', 'Accepted');
				showRouteBanner(TXT(`Заказ <b>${jobId}</b> принят`, `Job <b>${jobId}</b> accepted`), 'ok', 5000);
				return;
			}
			let message = `HTTP ${response.status}`;
			try {
				const data = await response.json();
				if (data && data.error)
					message = data.error;
			} catch (e) {
			}
			throw new Error(translateJobError(message));
		})
		.catch(error => {
			button.disabled = false;
			button.textContent = originalText;
			console.error(`Failed to accept job ${jobId}:`, error);
			showRouteBanner(TXT(`Не удалось принять заказ <b>${jobId}</b>: ${error.message}`, `Failed to accept job <b>${jobId}</b>: ${error.message}`), 'error', 8000);
		});
}

function completeJob(jobId, button) {
	button.disabled = true;
	const originalText = button.textContent;
	button.textContent = '…';

	const url = new URL('/job/complete', location);
	url.searchParams.set('job', jobId);

	fetch(url, { method: 'POST' })
		.then(async response => {
			if (response.ok) {
				button.textContent = TXT('Сдано', 'Completed');
				showRouteBanner(TXT(`Заказ <b>${jobId}</b> сдан`, `Job <b>${jobId}</b> completed`), 'ok', 5000);
				return;
			}
			let message = `HTTP ${response.status}`;
			try {
				const data = await response.json();
				if (data && data.error)
					message = data.error;
			} catch (e) {
			}
			throw new Error(translateJobError(message));
		})
		.catch(error => {
			button.disabled = false;
			button.textContent = originalText;
			console.error(`Failed to complete job ${jobId}:`, error);
			showRouteBanner(TXT(`Не удалось сдать заказ <b>${jobId}</b>: ${error.message}`, `Failed to complete job <b>${jobId}</b>: ${error.message}`), 'error', 8000);
		});
}

function updateCarJobs() {
	carJobIds.clear();
	allJobData.forEach((jobData, jobId) => {
		jobData.tasks.forEach(task => {
			task.cars.forEach(carId => {
				carJobIds.set(carId, jobId);
			});
		})
	});
	for ([carId, _] of allCarData) {
		updateCarRow(carId);
		updateCarMarker(carId);
	}
}

function updateJobListColors() {
	for (const elem of jobListBody.querySelectorAll('th.jobList-jobHeader')) {
		const title = elem.querySelector('.jobList-jobTitle');
		elem.style.background = colorForJobId(title ? title.textContent : elem.textContent);
	}
}

function updateJobList() {
	for (const elem of Array.from(jobListBody.childNodes))
		elem.remove();
	const sortedJobs = Array.from(allJobData.entries()).sort((a, b) => a[0].localeCompare(b[0]));
	sortedJobs
		.filter(([jobId, jobData]) => jobMatchesFilter(jobId, jobData))
		.forEach(([jobId, jobData]) => jobListBody.appendChild(jobElem(jobId, jobData)));
}

function updateAllJobs(jobs) {
	allJobData.clear();
	Object.entries(jobs).forEach(([jobId, jobData]) => allJobData.set(jobId, jobData));
	updateJobList();
	updateCarJobs();
}

let jobSearchTimeoutId;
function queueJobUpdate() {
	if (jobSearchTimeoutId)
		clearTimeout(jobSearchTimeoutId);
	jobSearchTimeoutId = setTimeout(updateJobList, 100);
}
document.getElementById('jobSearchText').addEventListener('input', e => {
	queueJobUpdate();
});
document.getElementById('jobActiveOnly').addEventListener('change', e => {
	queueJobUpdate();
})

/////////////////////
// track

const trackPolyLines = new Map();
const trackCoordinates = new Map();

function colorForYardId(yardId) {
	switch (yardId) {
		case 'CME': return '#686868';
		case 'CMS': return '#4e554e';
		case 'CP': return '#583d3d';
		case 'CS': return '#97adc2';
		case 'CW': return '#a7a7a7';
		case 'FF': return '#77a6e3';
		case 'FM': return '#ddaa4d';
		case 'FRC': return '#92b66a';
		case 'FRS': return '#609161';
		case 'GF': return '#c97fa2';
		case 'HB': return '#816c94';
		case 'HMB': return '#816c94';
		case 'IME': return '#b66861';
		case 'IMW': return '#9a5847';
		case 'MB': return '#988c5f';
		case 'MF': return '#dc885b';
		case 'MFMB': return '#dc885b';
		case 'OR': return '#935478';
		case 'OWC': return '#555a62';
		case 'OWN': return '#625d55';
		case 'SM': return '#7b8394';
		case 'SW': return '#cda888';
	}
}

function createTrackLabel(trackId, position, angle) {
	const size = 0.0002;
	const bounds = [[position[0] - size, position[1] - size], [position[0] + size, position[1] + size]];
	const rotation = `rotate(${-angle})`;

	const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
	svg.setAttribute('id', trackId)
	svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
	svg.setAttribute('viewBox', '-50 -10 100 20');
	svg.innerHTML = `<text text-anchor="middle" dominant-baseline="central" transform="${rotation}" font-family="Arial" font-weight="bold" fill="steelblue" stroke="black" stroke-width="0.25px">${trackId.slice(trackId.indexOf('-') + 1)}</text>`;
	L.svgOverlay(svg, bounds, { renderer: canvasRenderer })
		.addTo(map)
		.setZIndex(1000);
}

function pointDistance(p1, p2) {
	const d0 = p1[0] - p2[0];
	const d1 = p1[1] - p2[1];
	return Math.sqrt(d0 * d0 + d1 * d1);
}

function pointLerp(p1, p2, a) {
	return [
		(p2[0] - p1[0]) * a + p1[0],
		(p2[1] - p1[1]) * a + p1[1]
	];
}

function trackAngle(start, end) {
	return ((Math.atan2(end[0] - start[0], end[1] - start[1]) * 180 / Math.PI) + 270) % 180 - 90;
}

function polylineLength(coords) {
	let length = 0;
	for (let i = 0; i < coords.length - 1; i++)
		length += pointDistance(coords[i], coords[i + 1]);
	return length;
}

function pointAtDistanceFromStart(coords, distance) {
	let remaining = distance;
	for (let i = 0; i < coords.length - 1; i++) {
		const segmentLength = pointDistance(coords[i], coords[i + 1]);
		if (remaining <= segmentLength || i === coords.length - 2) {
			const t = segmentLength > 0 ? Math.max(0, Math.min(1, remaining / segmentLength)) : 0;
			return {
				point: pointLerp(coords[i], coords[i + 1], t),
				angle: trackAngle(coords[i], coords[i + 1])
			};
		}
		remaining -= segmentLength;
	}
	return { point: coords[0], angle: trackAngle(coords[0], coords[1] || coords[0]) };
}

function pointAtDistanceFromEnd(coords, distance) {
	let remaining = distance;
	for (let i = coords.length - 1; i > 0; i--) {
		const segmentLength = pointDistance(coords[i], coords[i - 1]);
		if (remaining <= segmentLength || i === 1) {
			const t = segmentLength > 0 ? Math.max(0, Math.min(1, remaining / segmentLength)) : 0;
			return {
				point: pointLerp(coords[i], coords[i - 1], t),
				angle: trackAngle(coords[i], coords[i - 1])
			};
		}
		remaining -= segmentLength;
	}
	return { point: coords[coords.length - 1], angle: trackAngle(coords[coords.length - 1], coords[coords.length - 2] || coords[coords.length - 1]) };
}

function createTrackLabels(trackId, coords) {
	if (!coords || coords.length < 2)
		return;

	// Put one label near each end of the track. The usual offset is 20 m;
	// on very short tracks it is reduced so the two labels do not collapse
	// into the same point.
	const totalLength = polylineLength(coords);
	const offset = Math.min(metersToDegrees * 20, totalLength * 0.35);
	const start = pointAtDistanceFromStart(coords, offset);
	const end = pointAtDistanceFromEnd(coords, offset);

	createTrackLabel(trackId, start.point, start.angle);
	createTrackLabel(trackId, end.point, end.angle);
}

const tracksReady = fetch(new URL('/track', location))
	.then(resp => resp.json())
	.then(tracks => {
		Object.entries(tracks).forEach(([trackId, coords]) => {
			const isSiding = !trackId.includes('#');
			const polyline = L.polyline(coords, {
				color: isSiding ? 'slategray' : 'lightsteelblue',
				interactive: false,
				renderer: canvasRenderer,
			}).addTo(map);
			trackPolyLines.set(trackId, polyline);
			trackCoordinates.set(trackId, polyline.getLatLngs());
			if (isSiding)
				createTrackLabels(trackId, coords)
		});
	});

/////////////////////
// junctions

var junctionDisplayNames = new Map();

const junctionsById = new Map();
const junctionBranchTrackIds = new Set();
const reservedJunctionKeys = new Set();

function applyHumpJunctionReservations() {
	const next = new Set();
	const addState = state => {
		if (!state || !state.active || state.paused || !Array.isArray(state.junctions))
			return;
		for (const junction of state.junctions) {
			if (junction && junction.reserved === true && junction.id)
				next.add(junction.id);
		}
	};
	addState(humpState);
	addState(humpExtraState);
	const changed = [];
	for (const key of new Set([...reservedJunctionKeys, ...next])) {
		if (reservedJunctionKeys.has(key) !== next.has(key))
			changed.push(key);
	}
	reservedJunctionKeys.clear();
	for (const key of next)
		reservedJunctionKeys.add(key);
	for (const key of changed) {
		const entry = junctionsById.get(key);
		if (!entry)
			continue;
		entry.reserved = next.has(key);
		if (entry.selectedBranch !== undefined)
			updateJunctionOverlay(key, entry.selectedBranch, entry.occupied, entry.occupiedBy, entry.reserved);
	}
}

function rebuildJunctionBranchTrackIds() {
	junctionBranchTrackIds.clear();
	junctionsById.forEach(junction => {
		if (junction.branches)
			junction.branches.forEach(trackId => junctionBranchTrackIds.add(trackId));
	});
}

function addJunction(data) {
	let entry = junctionsById.get(data.jid);
	if (entry !== undefined) {
		const wasOccupied = entry.occupied === true;
		const wasReserved = entry.reserved === true;
		entry.branches = data.branches;
		entry.straight = data.straight;
		entry.occupied = data.occupied === true;
		entry.occupiedBy = data.occupiedBy || '';
		entry.reserved = data.reserved === true || reservedJunctionKeys.has(data.jid);
		if ((wasOccupied !== entry.occupied || wasReserved !== entry.reserved) && entry.selectedBranch !== undefined)
			updateJunctionOverlay(data.jid, entry.selectedBranch, entry.occupied, entry.occupiedBy, entry.reserved);
		return entry;
	}
	const marker = createJunctionMarker(data.position, data.jid, data.id);
	entry = {
		jid: data.jid,
		id: data.id,
		marker,
		branches: data.branches,
		straight: data.straight,
		occupied: data.occupied === true,
		occupiedBy: data.occupiedBy || '',
		reserved: data.reserved === true || reservedJunctionKeys.has(data.jid),
	};
	junctionsById.set(data.jid, entry);
	return entry;
}

const junctionsReady = tracksReady
	.then(_ => fetch(new URL('/junction', location)))
	.then(resp => resp.json())
	.then(allJunctionData => {
		allJunctionData.forEach(addJunction);
		rebuildJunctionBranchTrackIds();
	});

function toggleJunction(jid) {
	if (humpPickMode !== null || humpExtraPickMode !== null || humpTrainPickMode || humpPrepareMode)
		return;
	const junctionState = junctionsById.get(jid);
	if (junctionState) {
		if (junctionState.occupied) {
			showRouteBanner(
				TXT(`Стрелка занята вагоном ${junctionState.occupiedBy || '?'}. Перевод запрещён.`, `Switch occupied by car ${junctionState.occupiedBy || '?'}. Switching is not allowed.`),
				'error', 5000);
			return Promise.resolve(null);
		}
		if (junctionState.reserved) {
			showRouteBanner(
				TXT('Стрелка зарезервирована активным роспуском. Поставьте роспуск на паузу или остановите его.', 'Switch is reserved by an active hump. Pause or stop the hump first.'),
				'error', 6000);
			return Promise.resolve(null);
		}
	}
	const url = new URL('/junction/toggle', location);
	url.searchParams.set('jid', jid);
	return fetch(url, { method: 'POST' })
		.then(r => r.json().catch(() => null).then(data => ({ status: r.status, data })))
		.then(({ status, data }) => {
			if (status === 403) console.warn('No permission to toggle junction ' + jid);
			else if (status === 404) console.warn('Junction not found: ' + jid);
			else if (status === 409 && data && data.error)
				showRouteBanner(data.error, 'error', 5000);
			return data;
		})
		.catch(err => {
			console.error(`Failed to toggle junction ${jid}:`, err);
			throw err;
		});
}

const junctionCanvasSize = 60;
const junctionCircleRadius = 25; // 50 px diameter
const junctionLabelHeight = 10;

function createJunctionSign(selectedBranch, straight) {
	if (selectedBranch === null || selectedBranch === undefined || straight === undefined || straight === null || straight < 0)
		return '';
	const arm = 12;
	const stroke = 'white';
	const width = 7;
	let sign = `<line x1="${-arm}" y1="0" x2="${arm}" y2="0" stroke="${stroke}" stroke-width="${width}" stroke-linecap="round" opacity="90%"/>`;
	if (selectedBranch === straight)
		sign += `<line x1="0" y1="${-arm}" x2="0" y2="${arm}" stroke="${stroke}" stroke-width="${width}" stroke-linecap="round" opacity="90%"/>`;
	return sign;
}

function createJunctionShape(selectedBranch, straight, locked) {
	const halo = locked
		? `<circle cx="0" cy="0" r="${junctionCircleRadius + 4}" fill="none" stroke="#ff2d2d" stroke-width="4" opacity="95%" pointer-events="none"/>`
		: '';
	return `<circle cx="0" cy="0" r="${junctionCircleRadius}" fill="red" opacity="50%"/>` +
		halo +
		createJunctionSign(selectedBranch, straight) +
		`<circle cx="0" cy="0" r="${junctionCircleRadius}" fill="none" stroke="black" stroke-width="1" opacity="50%"/>` +
		// Invisible hit area that exactly matches the icon circle. The overlay
		// element itself is larger (it also contains the label), so without this
		// the whole SVG bounding box would react to clicks.
		`<circle cx="0" cy="0" r="${junctionCircleRadius}" fill="none" pointer-events="all"/>`;
}

function createJunctionLabel(junctionId) {
	const displayName = junctionDisplayNames.get(junctionId) || junctionId;
	const labelTop = junctionCircleRadius + 1;
	const labelWidth = junctionCircleRadius * 2;
	return `<rect x="${-labelWidth / 2}" y="${labelTop}" width="${labelWidth}" height="${junctionLabelHeight}" fill="black" opacity="60%"/>
			<text x="${-labelWidth / 2 + 2}" y="${labelTop + junctionLabelHeight - 2}" font-size="8" fill="white" font-family="sans-serif">${displayName}</text>`;
}

function createJunctionOverlay(jid) {
	const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
	svg.setAttribute('id', `J-${jid.replace(/[^A-Za-z0-9_-]/g, '_')}`);
	svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
	svg.setAttribute('viewBox', `${-junctionCanvasSize / 2} ${-junctionCanvasSize} ${junctionCanvasSize} ${junctionCanvasSize * 2}`);
	svg.innerHTML = createJunctionShape(null) + createJunctionLabel(jid);
	// The SVG viewport is much larger than the circle (it also covers the
	// label and preserves the aspect ratio). Only the explicit hit circle
	// inside createJunctionShape should receive pointer events.
	svg.style.pointerEvents = 'none';
	return svg;
}

function updateJunctionOverlay(jid, selectedBranch, occupied, occupiedBy, reserved) {
	const junction = junctionsById.get(jid);
	if (!junction)
		return;

	junction.selectedBranch = selectedBranch;
	junction.occupied = occupied === true;
	junction.occupiedBy = occupiedBy || '';
	if (reserved !== undefined)
		junction.reserved = reserved === true;

	const locked = junction.occupied || junction.reserved === true;
	junction.marker.getElement().innerHTML =
		createJunctionShape(selectedBranch, junction.straight, locked) + createJunctionLabel(jid);
	junction.marker.getElement().title = junction.occupied
		? TXT(`Стрелка занята вагоном ${junction.occupiedBy || '?'}`, `Switch occupied by car ${junction.occupiedBy || '?'}`)
		: (junction.reserved ? TXT('Стрелка зарезервирована активным роспуском', 'Switch reserved by an active hump') : '');

	const selectedTrackId = junction.branches ? junction.branches[selectedBranch] : undefined;
	const selectedPolyLine = selectedTrackId ? trackPolyLines.get(selectedTrackId) : undefined;
	if (selectedPolyLine)
		selectedPolyLine.setStyle({ color: 'steelblue', dashArray: null, weight: 3 });

	const otherIndex = selectedBranch === 0 ? 1 : 0;
	const otherTrackId = junction.branches ? junction.branches[otherIndex] : undefined;
	const otherPolyLine = otherTrackId ? trackPolyLines.get(otherTrackId) : undefined;
	if (otherPolyLine)
		otherPolyLine
			.setStyle({ color: 'lightsteelblue', dashArray: "6 12", weight: 3 })
			.bringToBack();

	// Occupied branch stays red; a switch reserved by a running hump is
	// highlighted green on the solid (currently selected) branch.
	if (junction.occupied && selectedPolyLine) {
		selectedPolyLine.setStyle({ color: '#ff2d2d', dashArray: null, weight: 5 }).bringToFront();
	} else if (junction.reserved === true && selectedPolyLine) {
		selectedPolyLine.setStyle({ color: '#2ecc71', dashArray: null, weight: 5 }).bringToFront();
	}
}

function getJunctionOverlayBounds(position) {
	const size = metersToDegrees * 5;
	return [
		[
			position[0] - size,
			position[1] - size / 2
		],
		[
			position[0] + size,
			position[1] + size / 2
		]
	];
}

function createJunctionMarker(p, jid, displayName) {
	junctionDisplayNames.set(jid, displayName);
	return L.svgOverlay(
		createJunctionOverlay(jid),
		getJunctionOverlayBounds(p),
		{ interactive: true, renderer: canvasRenderer, pane: 'gorkaObjectsPane' })
		.addEventListener('click', () => toggleJunction(jid))
		.addTo(map)
		.setZIndex(Math.floor(p[0] * 100000 + p[1] * 100000));
}

let junctionRefreshRequested = false;

function requestJunctionRefresh() {
	if (junctionRefreshRequested)
		return;
	junctionRefreshRequested = true;
	setTimeout(() => {
		junctionRefreshRequested = false;
		fetch(new URL('/junction', location))
			.then(resp => resp.json())
			.then(allJunctionData => {
				const liveKeys = new Set();
				allJunctionData.forEach(data => {
					liveKeys.add(data.jid);
					addJunction(data);
				});
				for (const [jid, entry] of Array.from(junctionsById.entries())) {
					if (!liveKeys.has(jid)) {
						entry.marker.remove();
						junctionsById.delete(jid);
						junctionDisplayNames.delete(jid);
					}
				}
				rebuildJunctionBranchTrackIds();
			})
			.catch(err => console.warn('Failed to refresh junction data', err));
	}, 500);
}

function updateAllJunctions(states) {
	if (Array.isArray(states)) {
		// Legacy index-based payload.
		const list = Array.from(junctionsById.values());
		states.forEach((state, index) => {
			if (list[index])
				updateJunctionOverlay(list[index].jid, state);
		});
		return;
	}

	for (const [jid, state] of Object.entries(states)) {
		if (!junctionsById.has(jid)) {
			requestJunctionRefresh();
			continue;
		}
		if (state !== null && typeof state === 'object') {
			const reserved = state.reserved === undefined
				? reservedJunctionKeys.has(jid)
				: state.reserved === true || reservedJunctionKeys.has(jid);
			updateJunctionOverlay(jid, state.branch, state.occupied === true, state.occupiedBy, reserved);
		} else {
			updateJunctionOverlay(jid, state);
		}
	}
}

// Hump yard tab: split a pushed train into cuts, one destination track per cut.
sidebar.addPanel({
	id: 'humpTab',
	tab: '<i class="fas fa-sort-amount-down"></i>',
	title: TXT('Расформирование', 'Hump Yard'),
	pane: TXT(`<div id="humpPane">
		<div id="destinationModeRow">
			<label for="destinationMode">Показывать:</label>
			<select id="destinationMode">
				<option value="station">Станция</option>
				<option value="mark">Разметка</option>
				<option value="carNumber">Номер вагона</option>
			</select>
		</div>
		<button id="humpPrepareButton" type="button" class="humpPrepareButton">Подготовить к роспуску</button>
		<div id="humpAssignmentsSection" class="humpAssignmentsSection">
			<button id="humpAssignmentsToggle" type="button" class="humpAssignmentsToggle">Таблица разметки ▾</button>
			<div id="humpAssignmentsBody" class="humpAssignmentsBody" style="display:none">
				<table id="destinationTable">
					<thead><tr><th>Станция</th><th>Разметка</th><th>Путь</th></tr></thead>
					<tbody id="destinationTableBody"></tbody>
				</table>
				<div id="destinationSaveRow">
					<input id="destinationSaveName" type="text" placeholder="Название (необязательно)" maxlength="80" autocomplete="off">
					<button id="destinationSaveButton" type="button">Сохранить разметку</button>
				</div>
				<div id="destinationFilesTitle">Сохранённые разметки</div>
				<div id="destinationFileList"></div>
			</div>
		</div>
		<div id="humpOperationsSection" class="humpOperationsSection">
			<button id="humpOperationsToggle" type="button" class="humpAssignmentsToggle">Расформирование (основное) ▾</button>
			<div id="humpOperationsBody" class="humpOperationsBody">
				<div class="humpSection">
					<button id="humpPickStartButton" type="button" class="humpActionButton">Расформирование с пути</button>
					<div id="humpStartTrack" class="humpTrackValue">—</div>
				</div>
				<div class="humpSection">
					<button id="humpPickDestButton" type="button" class="humpActionButton">Пути для расформирования.</button>
					<div id="humpDestList" class="humpDestList"></div>
				</div>
				<button id="kzpOpenButton" type="button" class="humpActionButton kzpOpenButton" title="Контроль заполнения путей">КЗП — контроль заполнения путей</button>
				<div id="humpModeRow" class="humpModeRow">
					<button id="humpModeRouteButton" type="button" class="humpModeButton humpModeActive">Маршрутный</button>
					<button id="humpModeAutoButton" type="button" class="humpModeButton">Автоматический</button>
				</div>
				<div id="humpRouteSection">
					<table id="humpTable">
						<thead><tr><th>№ отцепа</th><th>Путь</th><th></th></tr></thead>
						<tbody id="humpTableBody"></tbody>
					</table>
					<div id="humpAddRow">
						<button id="humpAddTailButton" type="button" class="humpSmallButton">Добавить</button>
						<button id="humpAddHeadButton" type="button" class="humpSmallButton">В голову</button>
					</div>
				</div>
				<div id="humpAutoSection" style="display:none">
					<div id="humpAutoTrainRow">
						<button id="humpSelectTrainButton" type="button" class="humpActionButton">Выбрать поезд</button>
						<button id="humpReverseTrainButton" type="button" class="humpSmallButton">Развернуть</button>
					</div>
					<table id="humpAutoTable">
						<thead><tr><th>№ отцепа</th><th>Путь</th><th>Кол-во вагонов</th><th>Назнач.</th><th class="humpAutoActionCol"></th></tr></thead>
						<tbody id="humpAutoTableBody"></tbody>
					</table>
				</div>
				<div id="humpRunRow" class="humpRunRow">
					<button id="humpRunButton" type="button" class="humpRunButton">Роспуск</button>
					<button id="humpPauseButton" type="button" class="humpPauseButton" title="Пауза">II</button>
				</div>
				<div id="humpStatus" class="humpStatus"></div>
				<div id="humpRunLog" class="humpRunLog"></div>
			</div>
		</div>
		<div id="humpExtraSection" class="humpOperationsSection">
			<button id="humpExtraToggle" type="button" class="humpAssignmentsToggle">Расформирование (доп) ▾</button>
			<div id="humpExtraBody" class="humpOperationsBody" style="display:none">
				<div id="humpExtraHint" class="humpExtraHint">
					Дополнительное расформирование работает только в маршрутном режиме.
					Таблица разметки и назначения вагонов здесь не применяются — они
					используются только в основном расформировании. Выберите путь начала,
					пути окончания и назначьте путь каждому отцепу вручную.
				</div>
				<div class="humpSection">
					<button id="humpExtraPickStartButton" type="button" class="humpActionButton">Расформирование с пути</button>
					<div id="humpExtraStartTrack" class="humpTrackValue">—</div>
				</div>
				<div class="humpSection">
					<button id="humpExtraPickDestButton" type="button" class="humpActionButton">Пути для расформирования.</button>
					<div id="humpExtraDestList" class="humpDestList"></div>
				</div>
				<table id="humpExtraTable">
					<thead><tr><th>№ отцепа</th><th>Путь</th><th></th></tr></thead>
					<tbody id="humpExtraTableBody"></tbody>
				</table>
				<div id="humpExtraAddRow">
					<button id="humpExtraAddTailButton" type="button" class="humpSmallButton">Добавить</button>
					<button id="humpExtraAddHeadButton" type="button" class="humpSmallButton">В голову</button>
				</div>
				<div id="humpExtraRunRow" class="humpRunRow">
					<button id="humpExtraRunButton" type="button" class="humpRunButton">Роспуск</button>
					<button id="humpExtraPauseButton" type="button" class="humpPauseButton" title="Пауза">II</button>
				</div>
				<div id="humpExtraStatus" class="humpStatus"></div>
				<div id="humpExtraRunLog" class="humpRunLog"></div>
			</div>
		</div>
	</div>`, `<div id="humpPane">
		<div id="destinationModeRow">
			<label for="destinationMode">Show:</label>
			<select id="destinationMode">
				<option value="station">Station</option>
				<option value="mark">Mark</option>
				<option value="carNumber">Car number</option>
			</select>
		</div>
		<button id="humpPrepareButton" type="button" class="humpPrepareButton">Prepare for hump</button>
		<div id="humpAssignmentsSection" class="humpAssignmentsSection">
			<button id="humpAssignmentsToggle" type="button" class="humpAssignmentsToggle">Marking table ▾</button>
			<div id="humpAssignmentsBody" class="humpAssignmentsBody" style="display:none">
				<table id="destinationTable">
					<thead><tr><th>Station</th><th>Mark</th><th>Track</th></tr></thead>
					<tbody id="destinationTableBody"></tbody>
				</table>
				<div id="destinationSaveRow">
					<input id="destinationSaveName" type="text" placeholder="Name (optional)" maxlength="80" autocomplete="off">
					<button id="destinationSaveButton" type="button">Save markings</button>
				</div>
				<div id="destinationFilesTitle">Saved markings</div>
				<div id="destinationFileList"></div>
			</div>
		</div>
		<div id="humpOperationsSection" class="humpOperationsSection">
			<button id="humpOperationsToggle" type="button" class="humpAssignmentsToggle">Hump (main) ▾</button>
			<div id="humpOperationsBody" class="humpOperationsBody">
				<div class="humpSection">
					<button id="humpPickStartButton" type="button" class="humpActionButton">Hump from track</button>
					<div id="humpStartTrack" class="humpTrackValue">—</div>
				</div>
				<div class="humpSection">
					<button id="humpPickDestButton" type="button" class="humpActionButton">Destination tracks</button>
					<div id="humpDestList" class="humpDestList"></div>
				</div>
				<button id="kzpOpenButton" type="button" class="humpActionButton kzpOpenButton" title="Track occupancy control">KZP — track occupancy control</button>
				<div id="humpModeRow" class="humpModeRow">
					<button id="humpModeRouteButton" type="button" class="humpModeButton humpModeActive">Route</button>
					<button id="humpModeAutoButton" type="button" class="humpModeButton">Auto</button>
				</div>
				<div id="humpRouteSection">
					<table id="humpTable">
						<thead><tr><th>Cut #</th><th>Track</th><th></th></tr></thead>
						<tbody id="humpTableBody"></tbody>
					</table>
					<div id="humpAddRow">
						<button id="humpAddTailButton" type="button" class="humpSmallButton">Add</button>
						<button id="humpAddHeadButton" type="button" class="humpSmallButton">To head</button>
					</div>
				</div>
				<div id="humpAutoSection" style="display:none">
					<div id="humpAutoTrainRow">
						<button id="humpSelectTrainButton" type="button" class="humpActionButton">Select train</button>
						<button id="humpReverseTrainButton" type="button" class="humpSmallButton">Reverse</button>
					</div>
					<table id="humpAutoTable">
						<thead><tr><th>Cut #</th><th>Track</th><th>Cars</th><th>Dest.</th><th class="humpAutoActionCol"></th></tr></thead>
						<tbody id="humpAutoTableBody"></tbody>
					</table>
				</div>
				<div id="humpRunRow" class="humpRunRow">
					<button id="humpRunButton" type="button" class="humpRunButton">Hump</button>
					<button id="humpPauseButton" type="button" class="humpPauseButton" title="Pause">II</button>
				</div>
				<div id="humpStatus" class="humpStatus"></div>
				<div id="humpRunLog" class="humpRunLog"></div>
			</div>
		</div>
		<div id="humpExtraSection" class="humpOperationsSection">
			<button id="humpExtraToggle" type="button" class="humpAssignmentsToggle">Hump (extra) ▾</button>
			<div id="humpExtraBody" class="humpOperationsBody" style="display:none">
				<div id="humpExtraHint" class="humpExtraHint">
					The extra hump works in route mode only.
					The marking table and car destinations do not apply here — they
					are used only by the main hump. Choose the start track,
					destination tracks and assign a track to every cut manually.
				</div>
				<div class="humpSection">
					<button id="humpExtraPickStartButton" type="button" class="humpActionButton">Hump from track</button>
					<div id="humpExtraStartTrack" class="humpTrackValue">—</div>
				</div>
				<div class="humpSection">
					<button id="humpExtraPickDestButton" type="button" class="humpActionButton">Destination tracks</button>
					<div id="humpExtraDestList" class="humpDestList"></div>
				</div>
				<table id="humpExtraTable">
					<thead><tr><th>Cut #</th><th>Track</th><th></th></tr></thead>
					<tbody id="humpExtraTableBody"></tbody>
				</table>
				<div id="humpExtraAddRow">
					<button id="humpExtraAddTailButton" type="button" class="humpSmallButton">Add</button>
					<button id="humpExtraAddHeadButton" type="button" class="humpSmallButton">To head</button>
				</div>
				<div id="humpExtraRunRow" class="humpRunRow">
					<button id="humpExtraRunButton" type="button" class="humpRunButton">Hump</button>
					<button id="humpExtraPauseButton" type="button" class="humpPauseButton" title="Pause">II</button>
				</div>
				<div id="humpExtraStatus" class="humpStatus"></div>
				<div id="humpExtraRunLog" class="humpRunLog"></div>
			</div>
		</div>
	</div>`),
});

// KZP: track occupancy control for the hump yard destination tracks.
// The button lives in the main hump block; it toggles a graphical map overlay.

/////////////////////
// hump yard

const HUMP_STORAGE_KEY = 'gorka.hump.v1';
const HUMP_AUTO_STORAGE_KEY = 'gorka.hump.auto.v1';
let standardCarLength = 13.3;
let kzpRefreshSeconds = 3;

async function refreshModSettings() {
	try {
		const response = await fetch(new URL('/settings', location));
		if (!response.ok)
			return standardCarLength;
		const data = await response.json();
		const value = Number(data && data.standardCarLength);
		if (Number.isFinite(value) && value >= 5 && value <= 30)
			standardCarLength = value;
		const refresh = Number(data && data.kzpRefreshSeconds);
		if (Number.isFinite(refresh) && refresh >= 0.5 && refresh <= 60)
			kzpRefreshSeconds = refresh;
	} catch (error) {
		console.warn('Failed to read mod settings', error);
	}
	return standardCarLength;
}

let humpPlan = { start: null, destinations: [], cuts: [] };
let humpState = null;
let humpStateSignature = '';
let humpPickMode = null;
let humpBusy = false;

let humpStartHighlight = null;
let humpDestHighlights = [];
let humpMode = 'route';
let humpAssignmentsOpen = false;
let humpOperationsOpen = true;
let humpMarksFile = null;
let humpMarksFileName = null;
let humpStationPaths = {};
let humpAllStationPaths = {};
let humpTrainPickMode = false;
let humpPrepareMode = false;
let humpAutoCars = [];

let humpAutoCuts = [];
let humpAutoReversed = false;
let humpCutSplitState = null;

const HUMP_EXTRA_STORAGE_KEY = 'gorka.hump.extra.v1';
let humpExtraPlan = { start: null, destinations: [], cuts: [] };
let humpExtraState = null;
let humpExtraStateSignature = '';
let humpExtraPickMode = null;
let humpExtraBusy = false;
let humpExtraPlanSendTimer = null;
let humpExtraStartHighlight = null;
let humpExtraDestHighlights = [];
let humpExtraOpen = false;

function loadHumpSettings() {
	try {
		const raw = localStorage.getItem(HUMP_STORAGE_KEY);
		if (!raw)
			return;
		const data = JSON.parse(raw);
		if (!data || typeof data !== 'object')
			return;

		humpPlan.start = typeof data.start === 'string' && data.start.length > 0 ? data.start : null;
		humpPlan.destinations = Array.isArray(data.destinations)
			? data.destinations.filter(track => typeof track === 'string' && track.length > 0)
			: [];
		if (Array.isArray(data.cuts)) {
			let nextNumber = 1;
			humpPlan.cuts = data.cuts
				.filter(cut => cut && typeof cut === 'object')
				.map(cut => {
					const number = Number.isFinite(Number(cut.number)) ? Number(cut.number) : nextNumber;
					nextNumber = number + 1;
					return {
						id: typeof cut.id === 'string' && cut.id.length > 0 ? cut.id : uuidv4(),
						number: number,
						track: typeof cut.track === 'string' ? cut.track : '',
					};
				});
		}
		for (const cut of humpPlan.cuts) {
			if (!humpPlan.destinations.includes(cut.track))
				cut.track = '';
		}
	} catch (error) {
		console.warn('Failed to load hump plan', error);
	}
}

function saveHumpSettings() {
	try {
		localStorage.setItem(HUMP_STORAGE_KEY, JSON.stringify(humpPlan));
	} catch (error) {
		console.warn('Failed to save hump plan', error);
	}
}

function humpIsActive() {
	return !!(humpState && humpState.active);
}

function humpIsPaused(state) {
	return !!(state && state.active && state.paused);
}

// Only the dispatcher who started the hump may control or stop it.
function humpOwner(state) {
	return state && typeof state.owner === 'string' ? state.owner : '';
}

function humpCanControl(state) {
	if (!state || !state.active)
		return true;
	const owner = humpOwner(state);
	const user = typeof state.user === 'string' ? state.user : '';
	return owner === '' || user === '' || owner === user;
}

// Yellow highlight of the route the hump prepares for the current cut. It is
// shown for a few seconds whenever the prepared route changes (hump start or
// the next cut becomes current), so the dispatcher can see where the cut goes.
let humpRouteHighlightLayers = [];
let humpRouteHighlightKey = null;
let humpRouteHighlightTimer = null;

function clearHumpRouteHighlight() {
	if (humpRouteHighlightTimer !== null) {
		clearTimeout(humpRouteHighlightTimer);
		humpRouteHighlightTimer = null;
	}
	humpRouteHighlightLayers.forEach(layer => map.removeLayer(layer));
	humpRouteHighlightLayers = [];
}

function updateHumpRouteHighlight(state) {
	if (!state || !state.active || !Array.isArray(state.currentRoute) || state.currentRoute.length === 0) {
		humpRouteHighlightKey = null;
		clearHumpRouteHighlight();
		return;
	}

	const key = `${state.currentCutId || ''}:${state.currentRoute.join(',')}`;
	if (key === humpRouteHighlightKey)
		return;

	humpRouteHighlightKey = key;
	clearHumpRouteHighlight();
	humpRouteHighlightLayers = state.currentRoute
		.map(trackId => highlightTrack(trackId, '#ffd21e', 5))
		.filter(layer => layer !== null);
	humpRouteHighlightTimer = setTimeout(clearHumpRouteHighlight, 1500);
}

function humpActiveCuts() {
	return humpState && Array.isArray(humpState.cuts) ? humpState.cuts : [];
}

function humpActiveDestinations() {
	return humpState && Array.isArray(humpState.destinations) ? humpState.destinations : [];
}

function humpDisplayCuts() {
	return humpIsActive() ? humpActiveCuts() : humpPlan.cuts;
}

function humpDisplayDestinations() {
	return humpIsActive() ? humpActiveDestinations() : humpPlan.destinations;
}

function humpDisplayStart() {
	return humpIsActive() ? (humpState.start || null) : humpPlan.start;
}

function humpPlanPayload() {
	return {
		start: humpPlan.start || '',
		destinations: humpPlan.destinations.slice(),
		cuts: humpPlan.cuts.map(cut => ({ id: cut.id, number: cut.number, track: cut.track })),
	};
}

function humpActivePlanPayload() {
	return {
		start: humpState.start || '',
		destinations: humpActiveDestinations().slice(),
		cuts: humpActiveCuts().map(cut => {
			const base = { id: cut.id, number: cut.number, track: cut.track };
			const guids = Array.isArray(cut.guids) ? cut.guids : [];
			if (guids.length === 0)
				return base;
			return {
				...base,
				cars: cut.cars,
				length: cut.length,
				destination: cut.destination || '',
				guids: guids.slice(),
			};
		}),
	};
}

function canStartHump() {
	if (!humpPlan.start || humpPlan.destinations.length === 0)
		return false;
	if (humpMode === 'auto') {
		if (humpAutoCuts.length === 0)
			return false;
		return humpAutoCuts.every(cut => cut.track && humpPlan.destinations.includes(cut.track));
	}
	if (humpPlan.cuts.length === 0)
		return false;
	return humpPlan.cuts.every(cut => cut.track && humpPlan.destinations.includes(cut.track));
}

function updateHumpHighlights() {
	if (humpStartHighlight !== null) {
		map.removeLayer(humpStartHighlight);
		humpStartHighlight = null;
	}
	for (const layer of humpDestHighlights)
		map.removeLayer(layer);
	humpDestHighlights = [];

	const start = humpDisplayStart();
	if (start)
		humpStartHighlight = highlightTrack(start, '#ff9f1c', 5);

	for (const trackId of humpDisplayDestinations()) {
		const layer = highlightTrack(trackId, '#5b8def', 4);
		if (layer !== null)
			humpDestHighlights.push(layer);
	}
}

// Compact escape hatch: when a switch is waiting for the previous cut, the
// dispatcher can hand it over to the next cut manually.
function appendHumpSwitchActions(status, state, extra) {
	if (!state || !state.active || !Array.isArray(state.junctions))
		return;

	const canControl = humpCanControl(state);
	const waiting = state.junctions.filter(j => j && (j.state === 'waiting-clearance' || j.state === 'blocked' || j.failed === true));
	for (const junction of waiting.slice(0, 3)) {
		const row = document.createElement('div');
		row.className = 'humpStatusSwitch';

		const label = document.createElement('span');
		const name = String(junction.id || '').split('#')[0];
		const reason = junction.failed === true
			? TXT('не перевелась', 'failed')
			: (junction.state === 'blocked' ? TXT('занята', 'occupied') : TXT('ждём отцепа', 'waiting for cut'));
		label.textContent = TXT(`Стрелка ${name}: ${reason}`, `Switch ${name}: ${reason}`);

		row.appendChild(label);

		// The force button is owner-only; observers see the reason, not the action.
		if (canControl) {
			const button = document.createElement('button');
			button.type = 'button';
			button.className = 'humpSmallButton';
			button.textContent = TXT('Перевести', 'Throw');
			button.title = TXT('Принудительно передать стрелку следующему отцепу', 'Force-hand the switch to the next cut');
			button.addEventListener('click', () => forceHumpJunction(junction.id, extra));
			row.appendChild(button);
		}

		status.appendChild(row);
	}
}

async function forceHumpJunction(junctionId, extra) {
	try {
		const url = new URL(extra ? '/hump/extra/skip' : '/hump/skip', location);
		const response = await fetch(url, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ junction: junctionId }),
		});
		const data = await response.json().catch(() => null);
		if (!response.ok)
			throw new Error((data && data.error) || `HTTP ${response.status}`);
		if (data && typeof data === 'object') {
			if (extra)
				applyHumpExtraState(data);
			else
				applyHumpState(data);
		}
	} catch (error) {
		showRouteBanner(TXT(`Не удалось перевести стрелку: ${error.message}`, `Failed to throw the switch: ${error.message}`), 'error', 6000);
	}
}

let humpTransferDialogExtra = false;
let humpTransferRequestCurrent = null;
let humpTransferRequestModalKey = null;

function humpTransferBase(extra) {
	return extra ? '/hump/extra' : '/hump';
}

function applyHumpStateFor(extra, data) {
	if (extra)
		applyHumpExtraState(data);
	else
		applyHumpState(data);
}

async function runHumpTransferAction(extra, subAction, payload, okRu, okEn) {
	try {
		const response = await fetch(new URL(`${humpTransferBase(extra)}/transfer/${subAction}`, location), {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(payload || {}),
		});
		const data = await response.json().catch(() => null);
		if (!response.ok)
			throw new Error((data && data.error) || `HTTP ${response.status}`);
		if (data)
			applyHumpStateFor(extra, data);
		if (okRu && okEn)
			showRouteBanner(TXT(okRu, okEn), 'ok', 4000);
		return true;
	} catch (error) {
		showRouteBanner(
			TXT(`Не удалось выполнить действие с роспуском: ${error.message}`, `Failed to perform hump transfer action: ${error.message}`),
			'error', 7000);
		return false;
	}
}

function requestHumpTransfer(extra) {
	return runHumpTransferAction(extra, 'request', {},
		'Запрос на управление отправлен владельцу', 'Control request sent to the owner');
}

function claimHumpTransfer(extra) {
	return runHumpTransferAction(extra, 'claim', {},
		'Вы взяли роспуск на себя', 'You took over the hump');
}

function cancelHumpTransfer(extra, requestId) {
	if (!requestId)
		return;
	return runHumpTransferAction(extra, 'cancel', { id: requestId },
		'Запрос отменён', 'Request cancelled');
}

async function respondHumpTransfer(extra, requestId, accept) {
	const ok = await runHumpTransferAction(extra, 'respond', { id: requestId, accept: accept },
		accept ? 'Роспуск принят' : 'Запрос отклонён',
		accept ? 'Hump accepted' : 'Request declined');
	syncHumpTransferRequestModal();
	return ok;
}

function ensureHumpTransferRequestModal() {
	let modal = document.getElementById('humpTransferRequestModal');
	if (modal !== null)
		return modal;
	modal = document.createElement('div');
	modal.id = 'humpTransferRequestModal';
	modal.className = 'humpSplitModal';
	modal.style.display = 'none';
	modal.innerHTML = `
		<div class="humpSplitDialog humpTransferDialog">
			<div class="humpSplitHeader">
				<span id="humpTransferRequestTitle"></span>
			</div>
			<div class="humpTransferMessage" id="humpTransferRequestText"></div>
			<div class="humpSplitFooter">
				<button id="humpTransferDecline" type="button" class="humpSplitButton"></button>
				<button id="humpTransferAccept" type="button" class="humpSplitButton humpSplitSave"></button>
			</div>
		</div>`;
	document.body.appendChild(modal);
	modal.querySelector('#humpTransferDecline').addEventListener('click', () => {
		const current = humpTransferRequestCurrent;
		if (current)
			respondHumpTransfer(current.extra, current.request.id, false);
	});
	modal.querySelector('#humpTransferAccept').addEventListener('click', () => {
		const current = humpTransferRequestCurrent;
		if (current)
			respondHumpTransfer(current.extra, current.request.id, true);
	});
	return modal;
}

function findIncomingHumpTransfer() {
	for (const extra of [false, true]) {
		const state = extra ? humpExtraState : humpState;
		if (!state || !state.active || !state.paused)
			continue;
		const list = Array.isArray(state.incomingTransfers) ? state.incomingTransfers : [];
		if (list.length > 0)
			return { extra, request: list[0] };
	}
	return null;
}

function syncHumpTransferRequestModal() {
	const found = findIncomingHumpTransfer();
	const modal = document.getElementById('humpTransferRequestModal');
	if (!found) {
		humpTransferRequestCurrent = null;
		humpTransferRequestModalKey = null;
		if (modal !== null)
			modal.style.display = 'none';
		return;
	}
	const key = `${found.extra ? 'extra' : 'main'}:${found.request.id}`;
	if (humpTransferRequestModalKey === key && modal !== null && modal.style.display !== 'none')
		return;
	humpTransferRequestCurrent = found;
	humpTransferRequestModalKey = key;
	const dialog = ensureHumpTransferRequestModal();
	const from = found.request.from || '?';
	const isOffer = found.request.kind === 'offer';
	dialog.querySelector('#humpTransferRequestTitle').textContent = TXT('Передача роспуска', 'Hump transfer');
	dialog.querySelector('#humpTransferRequestText').textContent = isOffer
		? TXT(`Диспетчер ${from} предлагает вам принять роспуск. Принять управление?`, `Dispatcher ${from} offers you the hump. Accept control?`)
		: TXT(`Диспетчер ${from} просит передать ему управление роспуском. Принять?`, `Dispatcher ${from} requests control of the hump. Accept?`);
	dialog.querySelector('#humpTransferAccept').textContent = TXT('Принять', 'Accept');
	dialog.querySelector('#humpTransferDecline').textContent = TXT('Отклонить', 'Decline');
	dialog.style.display = 'flex';
}

function ensureHumpTransferDialog() {
	let modal = document.getElementById('humpTransferDialog');
	if (modal !== null)
		return modal;
	modal = document.createElement('div');
	modal.id = 'humpTransferDialog';
	modal.className = 'humpSplitModal';
	modal.style.display = 'none';
	modal.innerHTML = `
		<div class="humpSplitDialog humpTransferDialog">
			<div class="humpSplitHeader">
				<span id="humpTransferDialogTitle"></span>
				<button id="humpTransferDialogClose" type="button" class="humpSplitClose">×</button>
			</div>
			<div class="humpTransferMessage">
				<label for="humpTransferTargetSelect" id="humpTransferTargetLabel"></label>
				<select id="humpTransferTargetSelect"></select>
			</div>
			<div class="humpSplitFooter">
				<button id="humpTransferDialogCancel" type="button" class="humpSplitButton"></button>
				<button id="humpTransferDialogSend" type="button" class="humpSplitButton humpSplitSave"></button>
			</div>
		</div>`;
	document.body.appendChild(modal);
	modal.addEventListener('click', event => {
		if (event.target === modal)
			modal.style.display = 'none';
	});
	modal.querySelector('#humpTransferDialogClose').addEventListener('click', () => {
		modal.style.display = 'none';
	});
	modal.querySelector('#humpTransferDialogCancel').addEventListener('click', () => {
		modal.style.display = 'none';
	});
	modal.querySelector('#humpTransferDialogSend').addEventListener('click', async () => {
		const select = document.getElementById('humpTransferTargetSelect');
		const target = select && select.value;
		if (!target)
			return;
		modal.style.display = 'none';
		await runHumpTransferAction(humpTransferDialogExtra, 'offer', { target },
			`Предложение передано диспетчеру ${target}`, `Offer sent to dispatcher ${target}`);
	});
	return modal;
}

async function openHumpTransferDialog(extra) {
	const state = extra ? humpExtraState : humpState;
	if (!state || !state.active || !state.paused || !humpCanControl(state))
		return;
	humpTransferDialogExtra = extra;
	const modal = ensureHumpTransferDialog();
	modal.querySelector('#humpTransferDialogTitle').textContent = TXT('Передача роспуска', 'Transfer hump');
	modal.querySelector('#humpTransferTargetLabel').textContent = TXT('Выберите диспетчера:', 'Choose a dispatcher:');
	modal.querySelector('#humpTransferDialogCancel').textContent = TXT('Отмена', 'Cancel');
	modal.querySelector('#humpTransferDialogSend').textContent = TXT('Передать', 'Transfer');
	const select = modal.querySelector('#humpTransferTargetSelect');
	const send = modal.querySelector('#humpTransferDialogSend');
	select.innerHTML = '';
	select.disabled = true;
	send.disabled = true;
	modal.style.display = 'flex';
	try {
		const response = await fetch(new URL('/dispatchers', location));
		const names = await response.json().catch(() => null);
		const self = state.user || '';
		const list = Array.isArray(names) ? names.filter(name => name && name !== self) : [];
		if (list.length === 0) {
			const option = document.createElement('option');
			option.value = '';
			option.textContent = TXT('Нет других диспетчеров онлайн', 'No other dispatchers online');
			select.appendChild(option);
			return;
		}
		for (const name of list) {
			const option = document.createElement('option');
			option.value = name;
			option.textContent = name;
			select.appendChild(option);
		}
		select.disabled = false;
		send.disabled = false;
	} catch (error) {
		const option = document.createElement('option');
		option.value = '';
		option.textContent = TXT('Не удалось получить список диспетчеров', 'Failed to load dispatchers');
		select.appendChild(option);
	}
}

function appendHumpTransferControls(container, state, extra) {
	if (!state || !state.active)
		return;

	const ownerName = humpOwner(state);
	const owner = ownerName || '?';
	const paused = humpIsPaused(state);
	const canControl = humpCanControl(state);
	const ownerOnline = state.ownerOnline !== false;

	if (ownerName && !ownerOnline) {
		const remaining = Math.max(0, Math.ceil(Number(state.ownerOfflineRemaining) || 0));
		const offline = document.createElement('div');
		offline.className = 'humpStatusOffline';
		if (!paused) {
			offline.textContent = TXT(
				`Владелец ${owner} не в сети. Автопауза через ${remaining} с.`,
				`Owner ${owner} is offline. Auto-pause in ${remaining} s.`);
		} else if (state.claimAvailable) {
			offline.textContent = TXT(
				`Владелец ${owner} не в сети. Вы можете взять управление на себя.`,
				`Owner ${owner} is offline. You can take over now.`);
		} else {
			offline.textContent = TXT(
				`Владелец ${owner} не в сети. Взять управление можно через ${remaining} с.`,
				`Owner ${owner} is offline. Takeover available in ${remaining} s.`);
		}
		container.appendChild(offline);
	}

	if (!paused)
		return;

	const row = document.createElement('div');
	row.className = 'humpTransferRow';
	const outgoing = Array.isArray(state.outgoingTransfers) ? state.outgoingTransfers : [];

	const makeLink = (ru, en, cls, handler) => {
		const link = document.createElement('button');
		link.type = 'button';
		link.className = `humpLinkButton${cls ? ` ${cls}` : ''}`;
		link.textContent = TXT(ru, en);
		link.addEventListener('click', handler);
		return link;
	};

	if (canControl) {
		row.appendChild(makeLink('Передать роспуск', 'Transfer hump', '', () => openHumpTransferDialog(extra)));
		const offer = outgoing.find(item => item.kind === 'offer');
		if (offer) {
			const waiting = document.createElement('span');
			waiting.className = 'humpTransferNote';
			waiting.textContent = TXT(`Предложение: ${offer.to}`, `Offer: ${offer.to}`);
			row.appendChild(waiting);
			row.appendChild(makeLink('Отменить', 'Cancel', '', () => cancelHumpTransfer(extra, offer.id)));
		}
	} else if (state.claimAvailable) {
		row.appendChild(makeLink('Взять роспуск', 'Take over', 'humpLinkClaim', () => claimHumpTransfer(extra)));
	} else if (ownerOnline) {
		const request = outgoing.find(item => item.kind === 'request');
		if (request) {
			const waiting = document.createElement('span');
			waiting.className = 'humpTransferNote';
			waiting.textContent = TXT('Запрос на управление отправлен', 'Control request sent');
			row.appendChild(waiting);
			row.appendChild(makeLink('Отменить', 'Cancel', '', () => cancelHumpTransfer(extra, request.id)));
		} else {
			row.appendChild(makeLink('Запросить управление', 'Request control', '', () => requestHumpTransfer(extra)));
		}
	}

	if (row.childElementCount > 0)
		container.appendChild(row);
}

function notifyHumpClaimAvailable(previous, data) {
	if (!data || !data.active || !data.paused || !data.claimAvailable || !data.owner || !data.user)
		return;
	if (data.owner === data.user)
		return;
	if (previous && previous.active && previous.paused && previous.claimAvailable
		&& previous.owner === data.owner && previous.user === data.user)
		return;
	showRouteBanner(
		TXT(`Владелец роспуска ${data.owner} отключился, вы можете взять управление на себя.`,
			`Hump owner ${data.owner} is offline — you can take over the hump.`),
		'info', 10000);
}

function renderHumpStatus() {
	const status = document.getElementById('humpStatus');
	if (status === null)
		return;

	status.innerHTML = '';
	const active = humpIsActive();

	// Finished run: remove the run information for all clients. The log below
	// stays so anyone can review how the hump went. As soon as a new plan is
	// being prepared, the hints come back.
	const hasLocalPlan = humpMode === 'auto' ? humpAutoCuts.length > 0 : humpPlan.cuts.length > 0;
	if (!active && humpState && humpState.finished && !hasLocalPlan)
		return;

	if (humpState && humpState.error) {
		const error = document.createElement('div');
		error.className = 'humpStatusError';
		error.textContent = humpState.error;
		status.appendChild(error);
	}

	if (humpState && humpState.status) {
		const line = document.createElement('div');
		line.className = 'humpStatusLine';
		line.textContent = humpState.status;
		status.appendChild(line);
	}

	if (active && humpState && humpState.hint) {
		const hint = document.createElement('div');
		hint.className = 'humpStatusHintWarning';
		hint.textContent = humpState.hint;
		status.appendChild(hint);
	}

	if (active && !humpCanControl(humpState)) {
		const ownerLine = document.createElement('div');
		ownerLine.className = 'humpStatusOwner';
		ownerLine.textContent = TXT(`Роспуск ведёт ${humpOwner(humpState)}`, `Hump run by ${humpOwner(humpState)}`);
		status.appendChild(ownerLine);
	}

	if (!active && humpState && humpState.info) {
		const info = document.createElement('div');
		info.className = 'humpStatusInfo';
		info.textContent = humpState.info;
		status.appendChild(info);
	}

	if (active && humpState && humpState.currentCutNumber !== null && humpState.currentCutNumber !== undefined) {
		const current = document.createElement('div');
		current.className = 'humpStatusCurrent';
		const track = humpState.currentCutTrack ? ` → ${trackDisplayName(humpState.currentCutTrack)}` : '';
		current.textContent = TXT(`Текущий отцеп: ${humpState.currentCutNumber}${track}`, `Current cut: ${humpState.currentCutNumber}${track}`);
		status.appendChild(current);
	}

	if (!active && !(humpState && (humpState.error || humpState.info || humpState.status))) {
		const hint = document.createElement('div');
		hint.className = 'humpStatusHint';
		hint.textContent = TXT('Выберите «Расформирование с пути», добавьте «Пути для расформирования» и заполните таблицу отцепов.', 'Choose "Hump from track", add "Destination tracks" and fill in the cut table.');
		status.appendChild(hint);
	}

	appendHumpTransferControls(status, humpState, false);
	appendHumpSwitchActions(status, humpState, false);
}

function humpLogLine(entry) {
	const cars = entry.cars > 0 ? entry.cars : '?';
	const track = entry.track ? trackDisplayName(entry.track) : '-';
	let line = `${entry.number} - ${cars} - ${track}`;
	if (entry.state === 'wrong') {
		// The cut was assigned to one track but ended up on another; show the
		// actual track so the mistake is visible at a glance.
		if (entry.actualTrack)
			line += ` (${trackDisplayName(entry.actualTrack)})`;
		return line;
	}
	if (entry.state === 'entered' && entry.speed !== null && entry.speed !== undefined) {
		const speed = Number(entry.speed);
		if (Number.isFinite(speed))
			line += TXT(` (${speed.toFixed(1).replace('.0', '')} км/ч)`, ` (${speed.toFixed(1).replace('.0', '')} km/h)`);
	}
	return line;
}

function renderHumpLog() {
	const container = document.getElementById('humpRunLog');
	if (container === null)
		return;

	const entries = humpState && Array.isArray(humpState.log) ? humpState.log : [];
	container.innerHTML = '';
	if (entries.length === 0) {
		container.style.display = 'none';
		return;
	}

	container.style.display = 'flex';
	const title = document.createElement('div');
	title.className = 'humpRunLogTitle';
	title.textContent = TXT('Лог роспуска', 'Hump log');
	container.appendChild(title);

	for (const entry of entries) {
		const row = document.createElement('div');
		row.className = `humpRunLogEntry humpRunLog-${entry.state || 'waiting'}`;
		row.textContent = humpLogLine(entry);
		container.appendChild(row);
	}
}

function renderHumpPanel() {
	const active = humpIsActive();
	const canControl = humpCanControl(humpState);
	const paused = humpIsPaused(humpState);
	const canEditActive = active && paused && canControl;
	const serverMode = active && humpState && (humpState.mode === 'auto' || humpState.mode === 'route')
		? humpState.mode
		: null;
	const auto = serverMode !== null ? serverMode === 'auto' : humpMode === 'auto';
	const start = humpDisplayStart();
	const destinations = humpDisplayDestinations();
	const cuts = humpDisplayCuts();
	const currentCutId = active && humpState ? humpState.currentCutId : null;

	const routeSection = document.getElementById('humpRouteSection');
	if (routeSection !== null)
		routeSection.style.display = auto ? 'none' : 'block';
	const autoSection = document.getElementById('humpAutoSection');
	if (autoSection !== null)
		autoSection.style.display = auto ? 'block' : 'none';

	const modeRoute = document.getElementById('humpModeRouteButton');
	if (modeRoute !== null) {
		modeRoute.classList.toggle('humpModeActive', !auto);
		modeRoute.disabled = active;
	}
	const modeAuto = document.getElementById('humpModeAutoButton');
	if (modeAuto !== null) {
		modeAuto.classList.toggle('humpModeActive', auto);
		modeAuto.disabled = active;
	}

	const assignmentsToggle = document.getElementById('humpAssignmentsToggle');
	if (assignmentsToggle !== null)
		assignmentsToggle.textContent = humpAssignmentsOpen ? TXT('Таблица разметки ▴', 'Marking table ▴') : TXT('Таблица разметки ▾', 'Marking table ▾');
	const assignmentsBody = document.getElementById('humpAssignmentsBody');
	if (assignmentsBody !== null)
		assignmentsBody.style.display = humpAssignmentsOpen ? 'block' : 'none';

	const operationsToggle = document.getElementById('humpOperationsToggle');
	if (operationsToggle !== null) {
		operationsToggle.textContent = humpOperationsOpen ? TXT('Расформирование (основное) ▴', 'Hump (main) ▴') : TXT('Расформирование (основное) ▾', 'Hump (main) ▾');
		operationsToggle.classList.toggle('humpToggleRunning', active && !paused);
		operationsToggle.classList.toggle('humpTogglePaused', active && paused);
	}
	const operationsBody = document.getElementById('humpOperationsBody');
	if (operationsBody !== null)
		operationsBody.style.display = humpOperationsOpen ? 'block' : 'none';

	const startLabel = document.getElementById('humpStartTrack');
	if (startLabel !== null) {
		startLabel.textContent = start ? trackDisplayName(start) : '—';
		startLabel.title = start || '';
		startLabel.classList.toggle('humpTrackValueEmpty', !start);
	}

	const destList = document.getElementById('humpDestList');
	if (destList !== null) {
		destList.innerHTML = '';
		if (destinations.length === 0) {
			const empty = document.createElement('span');
			empty.className = 'humpDestEmpty';
			empty.textContent = TXT('Пути окончания не добавлены', 'No destination tracks added');
			destList.appendChild(empty);
		}
		for (const trackId of destinations) {
			const chip = document.createElement('span');
			chip.className = 'humpDestChip';
			chip.title = trackId;

			const label = document.createElement('span');
			label.textContent = trackDisplayName(trackId);

			const remove = document.createElement('button');
			remove.type = 'button';
			remove.className = 'humpDestRemove';
			remove.textContent = '×';
			remove.title = TXT('Убрать путь', 'Remove track');
			remove.disabled = active && !canEditActive;
			remove.addEventListener('click', () => removeHumpDestination(trackId));

			chip.append(label, remove);
			destList.appendChild(chip);
		}
	}

	const body = document.getElementById('humpTableBody');
	if (body !== null) {
		body.innerHTML = '';
		for (const cut of cuts) {
			const row = document.createElement('tr');
			if (active && cut.id === currentCutId)
				row.className = 'humpCutCurrent';

			const numberCell = document.createElement('td');
			numberCell.textContent = cut.number;

			const trackCell = document.createElement('td');
			const select = document.createElement('select');
			select.disabled = active && (cut.id === currentCutId || !canControl);
			const emptyOption = document.createElement('option');
			emptyOption.value = '';
			emptyOption.textContent = '—';
			select.appendChild(emptyOption);
			for (const trackId of destinations) {
				const option = document.createElement('option');
				option.value = trackId;
				option.textContent = trackDisplayName(trackId);
				select.appendChild(option);
			}
			select.value = destinations.includes(cut.track) ? cut.track : '';
			select.addEventListener('change', () => setHumpCutTrack(cut.id, select.value));
			trackCell.appendChild(select);

			const actionCell = document.createElement('td');
			const remove = document.createElement('button');
			remove.type = 'button';
			remove.className = 'humpCutRemove';
			remove.textContent = '×';
			remove.title = TXT('Удалить отцеп', 'Delete cut');
			remove.disabled = active && (cut.id === currentCutId || !canControl);
			remove.addEventListener('click', () => deleteHumpCut(cut.id));
			actionCell.appendChild(remove);

			row.append(numberCell, trackCell, actionCell);
			if (active && canControl && cut.id !== currentCutId) {
				row.classList.add('humpCutSelectable');
				row.title = TXT('Сделать текущим', 'Make current');
				row.addEventListener('click', event => {
					const tag = event.target && event.target.tagName;
					if (tag === 'SELECT' || tag === 'OPTION' || tag === 'BUTTON')
						return;
					selectHumpCut(cut.id, false);
				});
			}
			body.appendChild(row);
		}
	}

	const pickStart = document.getElementById('humpPickStartButton');
	if (pickStart !== null) {
		pickStart.disabled = active;
		pickStart.classList.toggle('humpActionActive', humpPickMode === 'start');
	}

	const prepare = document.getElementById('humpPrepareButton');
	if (prepare !== null) {
		prepare.disabled = false;
		prepare.classList.toggle('humpActionActive', humpPrepareMode);
		prepare.title = TXT('Перекрыть рукава и отпустить тормоза у состава', 'Close hoses and release train brakes');
	}

	const pickDest = document.getElementById('humpPickDestButton');
	if (pickDest !== null) {
		pickDest.disabled = active && !canEditActive;
		pickDest.classList.toggle('humpActionActive', humpPickMode === 'dest');
	}

	const addTail = document.getElementById('humpAddTailButton');
	if (addTail !== null)
		addTail.disabled = active && !canControl;

	const addHead = document.getElementById('humpAddHeadButton');
	if (addHead !== null)
		addHead.disabled = active;

	const run = document.getElementById('humpRunButton');
	if (run !== null) {
		const owner = humpOwner(humpState);
		run.classList.toggle('humpRunActive', active);
		run.classList.toggle('humpRunOwned', active && !canControl);
		run.disabled = humpBusy || (!active && !canStartHump()) || (active && !canControl);
		run.textContent = active ? (owner ? TXT(`Роспуск (${owner})`, `Hump (${owner})`) : TXT('Роспуск', 'Hump')) : TXT('Начать', 'Start');
		run.title = active
			? (canControl ? TXT('Остановить роспуск', 'Stop hump') : TXT(`Роспуск ведёт ${owner}`, `Hump run by ${owner}`))
			: (canStartHump()
				? TXT('Начать роспуск', 'Start hump')
				: (auto
					? TXT('Заполните таблицу разметки, выберите поезд и назначьте пути', 'Fill in the marking table, select a train and assign tracks')
					: TXT('Заполните путь начала, пути окончания и таблицу', 'Fill in the start track, destination tracks and the table')));
	}

	const pause = document.getElementById('humpPauseButton');
	if (pause !== null) {
		pause.disabled = humpBusy || !active || !canControl;
		pause.classList.toggle('humpPauseActive', paused);
		pause.textContent = paused ? '▶' : 'II';
		pause.title = paused
			? TXT('Продолжить роспуск', 'Resume hump')
			: TXT('Поставить роспуск на паузу', 'Pause hump');
	}

	const selectTrain = document.getElementById('humpSelectTrainButton');
	if (selectTrain !== null) {
		selectTrain.disabled = active;
		selectTrain.classList.toggle('humpActionActive', humpTrainPickMode);
	}

	const reverseTrain = document.getElementById('humpReverseTrainButton');
	if (reverseTrain !== null) {
		if (active) {
			const remaining = humpActiveCuts().length;
			reverseTrain.disabled = !canEditActive || remaining <= 1;
		} else {
			reverseTrain.disabled = humpAutoCuts.length === 0;
		}
	}

	if (auto) {
		renderHumpAutoTable();
	}

	renderHumpStatus();
	renderHumpLog();
}

function setHumpPickMode(mode) {
	if (mode !== null) {
		if (humpPrepareMode)
			setHumpPrepareMode(false);
		if (humpExtraPickMode !== null)
			setHumpExtraPickMode(null);
		if (humpTrainPickMode)
			setHumpTrainPickMode(false);
		if (routeShiftMode)
			setRouteShiftMode(false);
		if (handbrakeMode)
			toggleHandbrakeMode();
		if (trainInfoMode)
			setTrainInfoMode(false);
	}

	humpPickMode = mode;
	const pickStart = document.getElementById('humpPickStartButton');
	if (pickStart !== null)
		pickStart.classList.toggle('humpActionActive', mode === 'start');
	const pickDest = document.getElementById('humpPickDestButton');
	if (pickDest !== null)
		pickDest.classList.toggle('humpActionActive', mode === 'dest');
	updateRouteCursor();

	if (mode === 'start') {
		showRouteBanner(
			TXT('Кликните по пути начала (откуда идут вагоны)', 'Click the start track (where the cars come from)') +
			TXT('<span class="routeBanner-hint">Esc — отмена</span>', '<span class="routeBanner-hint">Esc — cancel</span>'),
			'info', 0);
	} else if (mode === 'dest') {
		showRouteBanner(
			TXT('Кликайте по путям, на которые хотите расформировать состав.', 'Click the tracks you want to hump the train to.') +
			TXT('<span class="routeBanner-hint">Повторное нажатие или Escape — закончить</span>', '<span class="routeBanner-hint">Click again or press Escape to finish</span>'),
			'info', 0);
	} else {
		hideRouteBanner();
	}
}

function handleHumpTrackPick(trackId) {
	if (!trackId || humpPickMode === null)
		return;

	if (humpPickMode === 'start') {
		if (humpIsActive())
			return;
		humpPlan.start = trackId;
		saveHumpSettings();
		setHumpPickMode(null);
		sendHumpPlan();
		renderHumpPanel();
		updateHumpHighlights();
		showRouteBanner(TXT(`Путь начала: <b>${trackDisplayName(trackId)}</b>`, `Start track: <b>${trackDisplayName(trackId)}</b>`), 'ok', 4000);
		return;
	}

	if (humpIsActive()) {
		if (!(humpState && humpState.paused && humpCanControl(humpState)))
			return;
		if (!Array.isArray(humpState.destinations))
			humpState.destinations = [];
		if (!humpState.destinations.includes(trackId)) {
			humpState.destinations.push(trackId);
			sendActiveHumpPlan();
			renderHumpPanel();
			updateHumpHighlights();
			showRouteBanner(TXT(`Добавлен путь: <b>${trackDisplayName(trackId)}</b>`, `Track added: <b>${trackDisplayName(trackId)}</b>`), 'ok', 2500);
		}
		return;
	}

	if (!humpPlan.destinations.includes(trackId)) {
		humpPlan.destinations.push(trackId);
		applyHumpDefaultMappings();
		saveHumpSettings();
		sendHumpPlan();
		renderHumpPanel();
		renderDestinationTable();
		updateHumpHighlights();
		showRouteBanner(TXT(`Добавлен путь: <b>${trackDisplayName(trackId)}</b>`, `Track added: <b>${trackDisplayName(trackId)}</b>`), 'ok', 2500);
	}
}

function removeHumpDestination(trackId) {
	if (humpIsActive()) {
		if (!(humpState && humpState.paused && humpCanControl(humpState)))
			return;
		if (Array.isArray(humpState.destinations)) {
			humpState.destinations = humpState.destinations.filter(track => track !== trackId);
			sendActiveHumpPlan();
			renderHumpPanel();
			updateHumpHighlights();
		}
		return;
	}
	humpPlan.destinations = humpPlan.destinations.filter(track => track !== trackId);
	for (const cut of humpPlan.cuts) {
		if (cut.track === trackId)
			cut.track = '';
	}
	for (const station of Object.keys(humpStationPaths)) {
		if (humpStationPaths[station] === trackId)
			humpStationPaths[station] = '';
	}
	if (humpMarksFile !== null)
		humpAllStationPaths[humpMarksFile.name] = { ...humpStationPaths };
	saveHumpSettings();
	saveHumpAutoSettings();
	refreshHumpAutoCuts();
	sendHumpPlan();
	renderHumpPanel();
	renderDestinationTable();
	updateHumpHighlights();
}

function addHumpCut(toHead) {
	const active = humpIsActive();
	if (active && (!humpCanControl(humpState) || toHead))
		return;

	const cuts = active ? humpActiveCuts() : humpPlan.cuts;
	const destinations = active ? humpActiveDestinations() : humpPlan.destinations;
	let number = 1;
	if (cuts.length > 0)
		number = toHead ? cuts[0].number - 1 : cuts[cuts.length - 1].number + 1;

	const cut = { id: uuidv4(), number: number, track: destinations[0] || '' };
	if (toHead)
		cuts.unshift(cut);
	else
		cuts.push(cut);

	if (active) {
		sendActiveHumpPlan();
	} else {
		saveHumpSettings();
		sendHumpPlan();
	}
	renderHumpPanel();
}

function setHumpCutTrack(cutId, trackId) {
	if (humpIsActive()) {
		if (!humpCanControl(humpState))
			return;
		const cut = humpActiveCuts().find(item => item.id === cutId);
		if (cut === null || cut === undefined)
			return;
		cut.track = trackId;
		sendActiveHumpPlan();
	} else {
		const cut = humpPlan.cuts.find(item => item.id === cutId);
		if (cut === null || cut === undefined)
			return;
		cut.track = trackId;
		saveHumpSettings();
		sendHumpPlan();
	}
	renderHumpPanel();
}

function deleteHumpCut(cutId) {
	if (humpIsActive()) {
		if (!humpCanControl(humpState))
			return;
		const cuts = humpActiveCuts();
		if (cuts.length === 0 || cuts[0].id === cutId)
			return;
		humpState.cuts = cuts.filter(cut => cut.id !== cutId);
		sendActiveHumpPlan();
	} else {
		humpPlan.cuts = humpPlan.cuts.filter(cut => cut.id !== cutId);
		saveHumpSettings();
		sendHumpPlan();
	}
	renderHumpPanel();
}

async function sendHumpPlan() {
	try {
		const response = await fetch(new URL('/hump/plan', location), {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(humpPlanPayload()),
		});
		const data = await response.json().catch(() => null);
		if (!response.ok) {
			if (data && data.error)
				showRouteBanner(data.error, 'error', 8000);
			return;
		}
		if (data)
			applyHumpState(data);
	} catch (error) {
		console.warn('Failed to save hump plan', error);
	}
}

async function sendActiveHumpPlan() {
	if (!humpIsActive())
		return sendHumpPlan();
	try {
		const response = await fetch(new URL('/hump/plan', location), {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(humpActivePlanPayload()),
		});
		const data = await response.json().catch(() => null);
		if (!response.ok) {
			if (data && data.error)
				showRouteBanner(data.error, 'error', 8000);
			await refreshHumpState();
			return;
		}
		if (data)
			applyHumpState(data);
	} catch (error) {
		console.warn('Failed to update hump plan', error);
	}
}

async function startHump() {
	if (humpBusy)
		return;
	if (!canStartHump()) {
		showRouteBanner(TXT('Заполните путь начала, пути окончания и таблицу отцепов', 'Fill in the start track, destination tracks and the cut table'), 'error', 6000);
		return;
	}

	humpBusy = true;
	renderHumpPanel();
	try {
		const response = await fetch(new URL('/hump/start', location), {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(currentHumpPayload()),
		});
		const data = await response.json().catch(() => null);
		if (!response.ok) {
			showRouteBanner((data && data.error) || TXT('Не удалось начать роспуск', 'Failed to start the hump'), 'error', 10000);
			await refreshHumpState();
			return;
		}
		if (data)
			applyHumpState(data);
		if (humpState && humpState.active)
			showRouteBanner(TXT('Роспуск включён', 'Hump started'), 'ok', 3000);
	} catch (error) {
		showRouteBanner(TXT(`Не удалось начать роспуск: ${error.message}`, `Failed to start the hump: ${error.message}`), 'error', 8000);
	} finally {
		humpBusy = false;
		renderHumpPanel();
	}
}

async function stopHump() {
	if (humpBusy)
		return;
	humpBusy = true;
	renderHumpPanel();
	try {
		const response = await fetch(new URL('/hump/stop', location), {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: '{}',
		});
		const data = await response.json().catch(() => null);
		if (!response.ok) {
			showRouteBanner(TXT('Не удалось остановить роспуск', 'Failed to stop the hump'), 'error', 6000);
			return;
		}
		if (data)
			applyHumpState(data);
		showRouteBanner(TXT('Роспуск выключен', 'Hump stopped'), 'info', 3000);
	} catch (error) {
		showRouteBanner(TXT(`Не удалось остановить роспуск: ${error.message}`, `Failed to stop the hump: ${error.message}`), 'error', 6000);
	} finally {
		humpBusy = false;
		renderHumpPanel();
	}
}

async function setHumpPaused(paused, extra) {
	const busy = extra ? humpExtraBusy : humpBusy;
	if (busy)
		return;
	if (extra)
		humpExtraBusy = true;
	else
		humpBusy = true;
	if (extra)
		renderHumpExtraPanel();
	else
		renderHumpPanel();
	try {
		const path = extra ? '/hump/extra/pause' : '/hump/pause';
		const response = await fetch(new URL(path, location), {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ paused: paused }),
		});
		const data = await response.json().catch(() => null);
		if (!response.ok) {
			showRouteBanner((data && data.error) || TXT('Не удалось изменить паузу роспуска', 'Failed to change hump pause'), 'error', 6000);
			if (extra)
				await refreshHumpExtraState();
			else
				await refreshHumpState();
			return;
		}
		if (data) {
			if (extra)
				applyHumpExtraState(data);
			else
				applyHumpState(data);
		}
		showRouteBanner(
			paused
				? TXT('Роспуск поставлен на паузу', 'Hump paused')
				: TXT('Роспуск продолжен', 'Hump resumed'),
			'info', 3000);
	} catch (error) {
		showRouteBanner(TXT(`Не удалось изменить паузу роспуска: ${error.message}`, `Failed to change hump pause: ${error.message}`), 'error', 6000);
	} finally {
		if (extra)
			humpExtraBusy = false;
		else
			humpBusy = false;
		if (extra)
			renderHumpExtraPanel();
		else
			renderHumpPanel();
	}
}

function toggleHumpPause(extra) {
	const state = extra ? humpExtraState : humpState;
	if (!state || !state.active)
		return;
	setHumpPaused(!state.paused, extra);
}

async function selectHumpCut(cutId, extra) {
	if (!cutId)
		return;
	if (extra) {
		if (humpExtraIsActive() && !humpCanControl(humpExtraState))
			return;
	} else if (humpIsActive() && !humpCanControl(humpState)) {
		return;
	}
	const path = extra ? '/hump/extra/select' : '/hump/select';
	try {
		const response = await fetch(new URL(path, location), {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ cut: cutId }),
		});
		const data = await response.json().catch(() => null);
		if (!response.ok) {
			showRouteBanner((data && data.error) || TXT('Не удалось выбрать отцеп', 'Failed to select the cut'), 'error', 6000);
			return;
		}
		if (data) {
			if (extra)
				applyHumpExtraState(data);
			else
				applyHumpState(data);
		}
	} catch (error) {
		showRouteBanner(TXT(`Не удалось выбрать отцеп: ${error.message}`, `Failed to select the cut: ${error.message}`), 'error', 6000);
	}
}

function toggleHumpRun() {
	if (humpIsActive())
		stopHump();
	else
		startHump();
}

async function refreshHumpState() {
	try {
		const response = await fetch(new URL('/hump', location));
		if (!response.ok)
			return;
		applyHumpState(await response.json());
	} catch (error) {
		console.warn('Failed to refresh hump state', error);
	}
}

function applyHumpState(data) {
	if (!data || typeof data !== 'object')
		return;

	const signature = JSON.stringify([
		data.active,
		data.paused,
		data.mode,
		data.canReorderAll,
		data.finished,
		data.start,
		data.destinations,
		data.cuts,
		data.currentCutId,
		data.log,
		data.owner,
		data.user,
		data.status,
		Array.isArray(data.junctions)
			? data.junctions.map(j => `${j.id}:${j.state}:${j.failed}:${j.reserved}`)
			: null,
	]);
	const needRender = signature !== humpStateSignature;
	const previousState = humpState;
	const wasActive = !!(humpState && humpState.active);
	humpState = data;
	humpStateSignature = signature;
	if (humpCutSplitState
		&& ((data.active && (!data.paused || !humpCanControl(data))) || (!data.active && wasActive)))
		closeHumpCutSplitModal();
	notifyHumpClaimAvailable(previousState, data);
	applyHumpJunctionReservations();
	syncHumpTransferRequestModal();
	updateHumpRouteHighlight(data);

	if (data.active && !wasActive && humpPrepareMode)
		setHumpPrepareMode(false);

	// When the run ends, drop the local run information so every client sees
	// the same clean panel. The server-side log is kept for review.
	if (wasActive && !data.active && data.finished) {
		humpAutoCuts = [];
	}

	if (!data.active && humpPlan.cuts.length === 0 && Array.isArray(data.cuts) && data.cuts.length > 0) {
		humpPlan.start = data.start || null;
		humpPlan.destinations = Array.isArray(data.destinations) ? data.destinations.slice() : [];
		humpPlan.cuts = data.cuts.map(cut => ({
			id: cut.id,
			number: cut.number,
			track: cut.track,
			cars: cut.cars,
			destination: cut.destination || '',
		}));
		saveHumpSettings();
	}

	if (needRender) {
		renderHumpPanel();
		updateHumpHighlights();
	} else {
		renderHumpStatus();
		renderHumpLog();
	}
}

/////////////////////
// auxiliary hump (route mode only, anywhere on the map)

function humpExtraIsActive() {
	return !!(humpExtraState && humpExtraState.active);
}

function humpExtraActiveCuts() {
	return humpExtraState && Array.isArray(humpExtraState.cuts) ? humpExtraState.cuts : [];
}

function humpExtraActiveDestinations() {
	return humpExtraState && Array.isArray(humpExtraState.destinations) ? humpExtraState.destinations : [];
}

function humpExtraDisplayCuts() {
	return humpExtraIsActive() ? humpExtraActiveCuts() : humpExtraPlan.cuts;
}

function humpExtraDisplayDestinations() {
	return humpExtraIsActive() ? humpExtraActiveDestinations() : humpExtraPlan.destinations;
}

function humpExtraDisplayStart() {
	return humpExtraIsActive() ? (humpExtraState.start || null) : humpExtraPlan.start;
}

function loadHumpExtraSettings() {
	try {
		const raw = localStorage.getItem(HUMP_EXTRA_STORAGE_KEY);
		if (!raw)
			return;
		const data = JSON.parse(raw);
		if (!data || typeof data !== 'object')
			return;

		humpExtraPlan.start = typeof data.start === 'string' && data.start.length > 0 ? data.start : null;
		humpExtraPlan.destinations = Array.isArray(data.destinations)
			? data.destinations.filter(track => typeof track === 'string' && track.length > 0)
			: [];
		if (Array.isArray(data.cuts)) {
			let nextNumber = 1;
			humpExtraPlan.cuts = data.cuts
				.filter(cut => cut && typeof cut === 'object')
				.map(cut => {
					const number = Number.isFinite(Number(cut.number)) ? Number(cut.number) : nextNumber;
					nextNumber = number + 1;
					return {
						id: typeof cut.id === 'string' && cut.id.length > 0 ? cut.id : uuidv4(),
						number: number,
						track: typeof cut.track === 'string' ? cut.track : '',
					};
				});
		}
		for (const cut of humpExtraPlan.cuts) {
			if (!humpExtraPlan.destinations.includes(cut.track))
				cut.track = '';
		}
	} catch (error) {
		console.warn('Failed to load extra hump plan', error);
	}
}

function saveHumpExtraSettings() {
	try {
		localStorage.setItem(HUMP_EXTRA_STORAGE_KEY, JSON.stringify(humpExtraPlan));
	} catch (error) {
		console.warn('Failed to save extra hump plan', error);
	}
}

function humpExtraPlanPayload() {
	return {
		start: humpExtraPlan.start || '',
		destinations: humpExtraPlan.destinations.slice(),
		cuts: humpExtraPlan.cuts.map(cut => ({ id: cut.id, number: cut.number, track: cut.track })),
	};
}

function humpExtraActivePlanPayload() {
	return {
		start: humpExtraState.start || '',
		destinations: humpExtraActiveDestinations().slice(),
		cuts: humpExtraActiveCuts().map(cut => ({ id: cut.id, number: cut.number, track: cut.track })),
	};
}

function canStartHumpExtra() {
	if (!humpExtraPlan.start || humpExtraPlan.destinations.length === 0)
		return false;
	if (humpExtraPlan.cuts.length === 0)
		return false;
	return humpExtraPlan.cuts.every(cut => cut.track && humpExtraPlan.destinations.includes(cut.track));
}

function renderHumpExtraStatus() {
	const status = document.getElementById('humpExtraStatus');
	if (status === null)
		return;

	status.innerHTML = '';
	const active = humpExtraIsActive();

	if (humpExtraState && humpExtraState.error) {
		const error = document.createElement('div');
		error.className = 'humpStatusError';
		error.textContent = humpExtraState.error;
		status.appendChild(error);
	}

	if (humpExtraState && humpExtraState.status) {
		const line = document.createElement('div');
		line.className = 'humpStatusLine';
		line.textContent = humpExtraState.status;
		status.appendChild(line);
	}

	if (active && humpExtraState && humpExtraState.hint) {
		const hint = document.createElement('div');
		hint.className = 'humpStatusHintWarning';
		hint.textContent = humpExtraState.hint;
		status.appendChild(hint);
	}

	if (active && !humpCanControl(humpExtraState)) {
		const ownerLine = document.createElement('div');
		ownerLine.className = 'humpStatusOwner';
		ownerLine.textContent = TXT(`Роспуск ведёт ${humpOwner(humpExtraState)}`, `Hump run by ${humpOwner(humpExtraState)}`);
		status.appendChild(ownerLine);
	}

	if (!active && humpExtraState && humpExtraState.info) {
		const info = document.createElement('div');
		info.className = 'humpStatusInfo';
		info.textContent = humpExtraState.info;
		status.appendChild(info);
	}

	if (active && humpExtraState && humpExtraState.currentCutNumber !== null && humpExtraState.currentCutNumber !== undefined) {
		const current = document.createElement('div');
		current.className = 'humpStatusCurrent';
		const track = humpExtraState.currentCutTrack ? ` → ${trackDisplayName(humpExtraState.currentCutTrack)}` : '';
		current.textContent = TXT(`Текущий отцеп: ${humpExtraState.currentCutNumber}${track}`, `Current cut: ${humpExtraState.currentCutNumber}${track}`);
		status.appendChild(current);
	}

	if (!active && !(humpExtraState && (humpExtraState.error || humpExtraState.info || humpExtraState.status))) {
		const hint = document.createElement('div');
		hint.className = 'humpStatusHint';
		hint.textContent = TXT('Выберите «Расформирование с пути», добавьте «Пути для расформирования» и заполните таблицу отцепов.', 'Choose "Hump from track", add "Destination tracks" and fill in the cut table.');
		status.appendChild(hint);
	}

	appendHumpTransferControls(status, humpExtraState, true);
	appendHumpSwitchActions(status, humpExtraState, true);
}

function renderHumpExtraLog() {
	const container = document.getElementById('humpExtraRunLog');
	if (container === null)
		return;

	const entries = humpExtraState && Array.isArray(humpExtraState.log) ? humpExtraState.log : [];
	container.innerHTML = '';
	if (entries.length === 0) {
		container.style.display = 'none';
		return;
	}

	container.style.display = 'flex';
	const title = document.createElement('div');
	title.className = 'humpRunLogTitle';
	title.textContent = TXT('Лог роспуска (доп)', 'Hump log (extra)');
	container.appendChild(title);

	for (const entry of entries) {
		const row = document.createElement('div');
		row.className = `humpRunLogEntry humpRunLog-${entry.state || 'waiting'}`;
		row.textContent = humpLogLine(entry);
		container.appendChild(row);
	}
}

function renderHumpExtraPanel() {
	const active = humpExtraIsActive();
	const canControl = humpCanControl(humpExtraState);
	const paused = humpIsPaused(humpExtraState);
	const start = humpExtraDisplayStart();
	const destinations = humpExtraDisplayDestinations();
	const cuts = humpExtraDisplayCuts();
	const currentCutId = active && humpExtraState ? humpExtraState.currentCutId : null;

	const toggle = document.getElementById('humpExtraToggle');
	if (toggle !== null) {
		toggle.textContent = humpExtraOpen ? TXT('Расформирование (доп) ▴', 'Hump (extra) ▴') : TXT('Расформирование (доп) ▾', 'Hump (extra) ▾');
		toggle.classList.toggle('humpToggleRunning', active && !paused);
		toggle.classList.toggle('humpTogglePaused', active && paused);
	}
	const body = document.getElementById('humpExtraBody');
	if (body !== null)
		body.style.display = humpExtraOpen ? 'block' : 'none';

	const startLabel = document.getElementById('humpExtraStartTrack');
	if (startLabel !== null) {
		startLabel.textContent = start ? trackDisplayName(start) : '—';
		startLabel.title = start || '';
		startLabel.classList.toggle('humpTrackValueEmpty', !start);
	}

	const destList = document.getElementById('humpExtraDestList');
	if (destList !== null) {
		destList.innerHTML = '';
		if (destinations.length === 0) {
			const empty = document.createElement('span');
			empty.className = 'humpDestEmpty';
			empty.textContent = TXT('Пути окончания не добавлены', 'No destination tracks added');
			destList.appendChild(empty);
		}
		for (const trackId of destinations) {
			const chip = document.createElement('span');
			chip.className = 'humpDestChip';
			chip.title = trackId;

			const label = document.createElement('span');
			label.textContent = trackDisplayName(trackId);

			const remove = document.createElement('button');
			remove.type = 'button';
			remove.className = 'humpDestRemove';
			remove.textContent = '×';
			remove.title = TXT('Убрать путь', 'Remove track');
			remove.disabled = active;
			remove.addEventListener('click', () => removeHumpExtraDestination(trackId));

			chip.append(label, remove);
			destList.appendChild(chip);
		}
	}

	const tableBody = document.getElementById('humpExtraTableBody');
	if (tableBody !== null) {
		tableBody.innerHTML = '';
		for (const cut of cuts) {
			const row = document.createElement('tr');
			if (active && cut.id === currentCutId)
				row.className = 'humpCutCurrent';

			const numberCell = document.createElement('td');
			numberCell.textContent = cut.number;

			const trackCell = document.createElement('td');
			const select = document.createElement('select');
			select.disabled = active && (cut.id === currentCutId || !canControl);
			const emptyOption = document.createElement('option');
			emptyOption.value = '';
			emptyOption.textContent = '—';
			select.appendChild(emptyOption);
			for (const trackId of destinations) {
				const option = document.createElement('option');
				option.value = trackId;
				option.textContent = trackDisplayName(trackId);
				select.appendChild(option);
			}
			select.value = destinations.includes(cut.track) ? cut.track : '';
			select.addEventListener('change', () => setHumpExtraCutTrack(cut.id, select.value));
			trackCell.appendChild(select);

			const actionCell = document.createElement('td');
			const remove = document.createElement('button');
			remove.type = 'button';
			remove.className = 'humpCutRemove';
			remove.textContent = '×';
			remove.title = TXT('Удалить отцеп', 'Delete cut');
			remove.disabled = active && (cut.id === currentCutId || !canControl);
			remove.addEventListener('click', () => deleteHumpExtraCut(cut.id));
			actionCell.appendChild(remove);

			row.append(numberCell, trackCell, actionCell);
			if (active && canControl && cut.id !== currentCutId) {
				row.classList.add('humpCutSelectable');
				row.title = TXT('Сделать текущим', 'Make current');
				row.addEventListener('click', event => {
					const tag = event.target && event.target.tagName;
					if (tag === 'SELECT' || tag === 'OPTION' || tag === 'BUTTON')
						return;
					selectHumpCut(cut.id, true);
				});
			}
			tableBody.appendChild(row);
		}
	}

	const pickStart = document.getElementById('humpExtraPickStartButton');
	if (pickStart !== null) {
		pickStart.disabled = active;
		pickStart.classList.toggle('humpActionActive', humpExtraPickMode === 'start');
	}

	const pickDest = document.getElementById('humpExtraPickDestButton');
	if (pickDest !== null) {
		pickDest.disabled = active;
		pickDest.classList.toggle('humpActionActive', humpExtraPickMode === 'dest');
	}

	const addTail = document.getElementById('humpExtraAddTailButton');
	if (addTail !== null)
		addTail.disabled = active && !canControl;

	const addHead = document.getElementById('humpExtraAddHeadButton');
	if (addHead !== null)
		addHead.disabled = active;

	const run = document.getElementById('humpExtraRunButton');
	if (run !== null) {
		const owner = humpOwner(humpExtraState);
		run.classList.toggle('humpRunActive', active);
		run.classList.toggle('humpRunOwned', active && !canControl);
		run.disabled = humpExtraBusy || (!active && !canStartHumpExtra()) || (active && !canControl);
		run.textContent = active ? (owner ? TXT(`Роспуск (${owner})`, `Hump (${owner})`) : TXT('Роспуск', 'Hump')) : TXT('Начать', 'Start');
		run.title = active
			? (canControl ? TXT('Остановить роспуск', 'Stop hump') : TXT(`Роспуск ведёт ${owner}`, `Hump run by ${owner}`))
			: (canStartHumpExtra()
				? TXT('Начать роспуск', 'Start hump')
				: TXT('Заполните путь начала, пути окончания и таблицу', 'Fill in the start track, destination tracks and the table'));
	}

	const pause = document.getElementById('humpExtraPauseButton');
	if (pause !== null) {
		pause.disabled = humpExtraBusy || !active || !canControl;
		pause.classList.toggle('humpPauseActive', paused);
		pause.textContent = paused ? '▶' : 'II';
		pause.title = paused
			? TXT('Продолжить роспуск', 'Resume hump')
			: TXT('Поставить роспуск на паузу', 'Pause hump');
	}

	renderHumpExtraStatus();
	renderHumpExtraLog();
}

function updateHumpExtraHighlights() {
	if (humpExtraStartHighlight !== null) {
		map.removeLayer(humpExtraStartHighlight);
		humpExtraStartHighlight = null;
	}
	for (const layer of humpExtraDestHighlights)
		map.removeLayer(layer);
	humpExtraDestHighlights = [];

	const start = humpExtraDisplayStart();
	if (start)
		humpExtraStartHighlight = highlightTrack(start, '#ff9f1c', 5);

	for (const trackId of humpExtraDisplayDestinations()) {
		const layer = highlightTrack(trackId, '#5b8def', 4);
		if (layer !== null)
			humpExtraDestHighlights.push(layer);
	}
}

function setHumpExtraPickMode(mode) {
	if (mode !== null) {
		if (humpPrepareMode)
			setHumpPrepareMode(false);
		if (humpPickMode !== null)
			setHumpPickMode(null);
		if (humpTrainPickMode)
			setHumpTrainPickMode(false);
		if (routeShiftMode)
			setRouteShiftMode(false);
		if (handbrakeMode)
			toggleHandbrakeMode();
		if (trainInfoMode)
			setTrainInfoMode(false);
	}

	humpExtraPickMode = mode;
	const pickStart = document.getElementById('humpExtraPickStartButton');
	if (pickStart !== null)
		pickStart.classList.toggle('humpActionActive', mode === 'start');
	const pickDest = document.getElementById('humpExtraPickDestButton');
	if (pickDest !== null)
		pickDest.classList.toggle('humpActionActive', mode === 'dest');
	updateRouteCursor();

	if (mode === 'start') {
		showRouteBanner(
			TXT('Кликните по пути начала для дополнительного расформирования', 'Click the start track for the extra hump') +
			TXT('<span class="routeBanner-hint">Esc — отмена</span>', '<span class="routeBanner-hint">Esc — cancel</span>'),
			'info', 0);
	} else if (mode === 'dest') {
		showRouteBanner(
			TXT('Кликайте по путям, на которые хотите расформировать состав.', 'Click the tracks you want to hump the train to.') +
			TXT('<span class="routeBanner-hint">Повторное нажатие или Escape — закончить</span>', '<span class="routeBanner-hint">Click again or press Escape to finish</span>'),
			'info', 0);
	} else {
		hideRouteBanner();
	}
}

function handleHumpExtraTrackPick(trackId) {
	if (!trackId || humpExtraPickMode === null)
		return;

	if (humpExtraPickMode === 'start') {
		humpExtraPlan.start = trackId;
		saveHumpExtraSettings();
		setHumpExtraPickMode(null);
		sendHumpExtraPlan();
		renderHumpExtraPanel();
		updateHumpExtraHighlights();
		showRouteBanner(TXT(`Путь начала: <b>${trackDisplayName(trackId)}</b>`, `Start track: <b>${trackDisplayName(trackId)}</b>`), 'ok', 4000);
		return;
	}

	if (!humpExtraPlan.destinations.includes(trackId)) {
		humpExtraPlan.destinations.push(trackId);
		saveHumpExtraSettings();
		sendHumpExtraPlan();
		renderHumpExtraPanel();
		updateHumpExtraHighlights();
		showRouteBanner(TXT(`Добавлен путь: <b>${trackDisplayName(trackId)}</b>`, `Track added: <b>${trackDisplayName(trackId)}</b>`), 'ok', 2500);
	}
}

function removeHumpExtraDestination(trackId) {
	if (humpExtraIsActive())
		return;
	humpExtraPlan.destinations = humpExtraPlan.destinations.filter(track => track !== trackId);
	for (const cut of humpExtraPlan.cuts) {
		if (cut.track === trackId)
			cut.track = '';
	}
	saveHumpExtraSettings();
	sendHumpExtraPlan();
	renderHumpExtraPanel();
	updateHumpExtraHighlights();
}

function addHumpExtraCut(toHead) {
	const active = humpExtraIsActive();
	if (active && (!humpCanControl(humpExtraState) || toHead))
		return;

	const cuts = active ? humpExtraActiveCuts() : humpExtraPlan.cuts;
	const destinations = active ? humpExtraActiveDestinations() : humpExtraPlan.destinations;
	let number = 1;
	if (cuts.length > 0)
		number = toHead ? cuts[0].number - 1 : cuts[cuts.length - 1].number + 1;

	const cut = { id: uuidv4(), number: number, track: destinations[0] || '' };
	if (toHead)
		cuts.unshift(cut);
	else
		cuts.push(cut);

	if (active) {
		sendActiveHumpExtraPlan();
	} else {
		saveHumpExtraSettings();
		sendHumpExtraPlan();
	}
	renderHumpExtraPanel();
}

function setHumpExtraCutTrack(cutId, trackId) {
	if (humpExtraIsActive()) {
		if (!humpCanControl(humpExtraState))
			return;
		const cut = humpExtraActiveCuts().find(item => item.id === cutId);
		if (cut === null || cut === undefined)
			return;
		cut.track = trackId;
		sendActiveHumpExtraPlan();
	} else {
		const cut = humpExtraPlan.cuts.find(item => item.id === cutId);
		if (cut === null || cut === undefined)
			return;
		cut.track = trackId;
		saveHumpExtraSettings();
		sendHumpExtraPlan();
	}
	renderHumpExtraPanel();
}

function deleteHumpExtraCut(cutId) {
	if (humpExtraIsActive()) {
		if (!humpCanControl(humpExtraState))
			return;
		const cuts = humpExtraActiveCuts();
		if (cuts.length === 0 || cuts[0].id === cutId)
			return;
		humpExtraState.cuts = cuts.filter(cut => cut.id !== cutId);
		sendActiveHumpExtraPlan();
	} else {
		humpExtraPlan.cuts = humpExtraPlan.cuts.filter(cut => cut.id !== cutId);
		saveHumpExtraSettings();
		sendHumpExtraPlan();
	}
	renderHumpExtraPanel();
}

async function sendHumpExtraPlan() {
	clearTimeout(humpExtraPlanSendTimer);
	humpExtraPlanSendTimer = null;
	try {
		const response = await fetch(new URL('/hump/extra/plan', location), {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(humpExtraPlanPayload()),
		});
		const data = await response.json().catch(() => null);
		if (!response.ok) {
			if (data && data.error)
				showRouteBanner(data.error, 'error', 8000);
			return;
		}
		if (data)
			applyHumpExtraState(data);
	} catch (error) {
		console.warn('Failed to save extra hump plan', error);
	}
}

async function sendActiveHumpExtraPlan() {
	if (!humpExtraIsActive())
		return sendHumpExtraPlan();
	try {
		const response = await fetch(new URL('/hump/extra/plan', location), {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(humpExtraActivePlanPayload()),
		});
		const data = await response.json().catch(() => null);
		if (!response.ok) {
			if (data && data.error)
				showRouteBanner(data.error, 'error', 8000);
			await refreshHumpExtraState();
			return;
		}
		if (data)
			applyHumpExtraState(data);
	} catch (error) {
		console.warn('Failed to update extra hump plan', error);
	}
}

async function startHumpExtra() {
	if (humpExtraBusy)
		return;
	if (!canStartHumpExtra()) {
		showRouteBanner(TXT('Заполните путь начала, пути окончания и таблицу отцепов', 'Fill in the start track, destination tracks and the cut table'), 'error', 6000);
		return;
	}

	humpExtraBusy = true;
	renderHumpExtraPanel();
	try {
		const response = await fetch(new URL('/hump/extra/start', location), {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(humpExtraPlanPayload()),
		});
		const data = await response.json().catch(() => null);
		if (!response.ok) {
			showRouteBanner((data && data.error) || TXT('Не удалось начать роспуск', 'Failed to start the hump'), 'error', 10000);
			await refreshHumpExtraState();
			return;
		}
		if (data)
			applyHumpExtraState(data);
		if (humpExtraState && humpExtraState.active)
			showRouteBanner(TXT('Дополнительный роспуск включён', 'Extra hump started'), 'ok', 3000);
	} catch (error) {
		showRouteBanner(TXT(`Не удалось начать роспуск: ${error.message}`, `Failed to start the hump: ${error.message}`), 'error', 8000);
	} finally {
		humpExtraBusy = false;
		renderHumpExtraPanel();
	}
}

async function stopHumpExtra() {
	if (humpExtraBusy)
		return;
	humpExtraBusy = true;
	renderHumpExtraPanel();
	try {
		const response = await fetch(new URL('/hump/extra/stop', location), {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: '{}',
		});
		const data = await response.json().catch(() => null);
		if (!response.ok) {
			showRouteBanner(TXT('Не удалось остановить роспуск', 'Failed to stop the hump'), 'error', 6000);
			return;
		}
		if (data)
			applyHumpExtraState(data);
		showRouteBanner(TXT('Дополнительный роспуск выключен', 'Extra hump stopped'), 'info', 3000);
	} catch (error) {
		showRouteBanner(TXT(`Не удалось остановить роспуск: ${error.message}`, `Failed to stop the hump: ${error.message}`), 'error', 6000);
	} finally {
		humpExtraBusy = false;
		renderHumpExtraPanel();
	}
}

function toggleHumpExtraRun() {
	if (humpExtraIsActive())
		stopHumpExtra();
	else
		startHumpExtra();
}

async function refreshHumpExtraState() {
	try {
		const response = await fetch(new URL('/hump/extra', location));
		if (!response.ok)
			return;
		applyHumpExtraState(await response.json());
	} catch (error) {
		console.warn('Failed to refresh extra hump state', error);
	}
}

function applyHumpExtraState(data) {
	if (!data || typeof data !== 'object')
		return;

	const signature = JSON.stringify([
		data.active,
		data.paused,
		data.mode,
		data.canReorderAll,
		data.finished,
		data.start,
		data.destinations,
		data.cuts,
		data.currentCutId,
		data.log,
		data.owner,
		data.user,
		data.status,
		Array.isArray(data.junctions)
			? data.junctions.map(j => `${j.id}:${j.state}:${j.failed}:${j.reserved}`)
			: null,
	]);
	const needRender = signature !== humpExtraStateSignature;
	const previousState = humpExtraState;
	humpExtraState = data;
	humpExtraStateSignature = signature;
	notifyHumpClaimAvailable(previousState, data);
	applyHumpJunctionReservations();
	syncHumpTransferRequestModal();

	if (needRender) {
		renderHumpExtraPanel();
		updateHumpExtraHighlights();
	} else {
		renderHumpExtraStatus();
		renderHumpExtraLog();
	}
}

/////////////////////
// KZP: track occupancy control (free distance to the nearest car)

let kzpActive = false;
let kzpRefreshInterval = null;

function startKzpRefresh() {
	stopKzpRefresh();
	if (!kzpActive)
		return;
	kzpRefreshInterval = setInterval(() => {
		if (kzpActive)
			renderKzp();
	}, Math.max(500, kzpRefreshSeconds * 1000));
}

function stopKzpRefresh() {
	if (kzpRefreshInterval !== null) {
		clearInterval(kzpRefreshInterval);
		kzpRefreshInterval = null;
	}
}

const KZP_ORDER_KEY = 'gorka.kzp.order.v1';
const KZP_AUTO_ORDER_KEY = 'gorka.kzp.autoOrder.v1';
let kzpAutoOrder = true;
let kzpManualOrder = [];
try {
	kzpAutoOrder = localStorage.getItem(KZP_AUTO_ORDER_KEY) !== '0';
	const rawOrder = localStorage.getItem(KZP_ORDER_KEY);
	if (rawOrder) {
		const parsed = JSON.parse(rawOrder);
		if (Array.isArray(parsed))
			kzpManualOrder = parsed.filter(item => typeof item === 'string');
	}
} catch (error) {
	console.warn('Failed to load KZP order', error);
}

function kzpSortNumber(trackId) {
	const match = trackDisplayName(trackId).match(/(\d+)/);
	return match ? Number(match[1]) : -1;
}

function kzpAutoSorted(destinations) {
	return destinations.slice().sort((a, b) => {
		const an = kzpSortNumber(a);
		const bn = kzpSortNumber(b);
		if (an !== bn)
			return bn - an;
		return trackDisplayName(a).localeCompare(trackDisplayName(b), 'ru');
	});
}

function kzpOrderedDestinations() {
	const destinations = humpDisplayDestinations();
	if (kzpAutoOrder)
		return kzpAutoSorted(destinations);

	const available = new Set(destinations);
	const ordered = kzpManualOrder.filter(trackId => available.has(trackId));
	const missing = kzpAutoSorted(destinations.filter(trackId => !ordered.includes(trackId)));
	return ordered.concat(missing);
}

function saveKzpOrder() {
	try {
		localStorage.setItem(KZP_AUTO_ORDER_KEY, kzpAutoOrder ? '1' : '0');
		localStorage.setItem(KZP_ORDER_KEY, JSON.stringify(kzpManualOrder));
	} catch (error) {
		console.warn('Failed to save KZP order', error);
	}
}

function moveKzpTrack(trackId, delta) {
	const order = kzpOrderedDestinations();
	const index = order.indexOf(trackId);
	const target = index + delta;
	if (index < 0 || target < 0 || target >= order.length)
		return;
	const swapped = order[index];
	order[index] = order[target];
	order[target] = swapped;
	kzpManualOrder = order;
	kzpAutoOrder = false;
	saveKzpOrder();
	renderKzp();
}

function setKzpAutoOrder() {
	kzpAutoOrder = true;
	kzpManualOrder = [];
	saveKzpOrder();
	renderKzp();
}

const kzpOverlay = document.createElement('div');
kzpOverlay.id = 'kzpOverlay';
kzpOverlay.innerHTML = TXT(`<div class="kzpOverlayHeader">
	<span class="kzpOverlayTitle">КЗП — контроль заполнения путей</span>
	<span class="kzpHeaderActions">
		<button id="kzpAutoSortButton" type="button" class="kzpAutoSortButton" title="Сортировать 9 → 1">9→1</button>
		<button id="kzpCloseButton" type="button" class="kzpCloseButton" title="Закрыть">×</button>
	</span>
</div>
<div id="kzpSource" class="kzpSource"></div>
<div id="kzpHint" class="kzpHint"></div>
<div id="kzpGraph" class="kzpGraph"></div>
<div class="kzpLegend">
	<div><span class="kzpLegendFree">Фиолетовым</span> — сколько условных вагонов ещё влезет до ближайших вагонов.</div>
	<div><span class="kzpLegendCars">Жёлтым</span> — вагонов на пути: физических (условных).</div>
	<div><span class="kzpLegendTotal">Серым</span> — сколько условных вагонов всего может уместиться на путь.</div>
	<div><span class="kzpLegendCapacityLeft">Зеленым</span> — сколько всего условных вагонов влезет на путь без учета расцепов.</div>
</div>
<div id="kzpFooter" class="kzpFooter"></div>`, `<div class="kzpOverlayHeader">
	<span class="kzpOverlayTitle">KZP — track occupancy control</span>
	<span class="kzpHeaderActions">
		<button id="kzpAutoSortButton" type="button" class="kzpAutoSortButton" title="Sort 9 → 1">9→1</button>
		<button id="kzpCloseButton" type="button" class="kzpCloseButton" title="Close">×</button>
	</span>
</div>
<div id="kzpSource" class="kzpSource"></div>
<div id="kzpHint" class="kzpHint"></div>
<div id="kzpGraph" class="kzpGraph"></div>
<div class="kzpLegend">
	<div><span class="kzpLegendFree">Purple</span> — how many conditional cars still fit before the nearest cars.</div>
	<div><span class="kzpLegendCars">Yellow</span> — cars on the track: physical (conditional).</div>
	<div><span class="kzpLegendTotal">Grey</span> — total conditional cars that fit on the track.</div>
	<div><span class="kzpLegendCapacityLeft">Green</span> — total conditional cars that fit on the track without uncoupling.</div>
</div>
<div id="kzpFooter" class="kzpFooter"></div>`);
kzpOverlay.style.display = 'none';
document.body.appendChild(kzpOverlay);
makeFloatingWindowDraggable(
	kzpOverlay,
	kzpOverlay.querySelector('.kzpOverlayHeader'),
	'gorka.window.kzp.v1');

function toggleKzpPanel() {
	kzpActive = !kzpActive;
	kzpOverlay.style.display = kzpActive ? 'block' : 'none';
	const button = document.getElementById('kzpOpenButton');
	if (button !== null)
		button.classList.toggle('humpActionActive', kzpActive);
	if (kzpActive) {
		renderKzp();
		startKzpRefresh();
		refreshModSettings().then(() => {
			renderKzp();
			startKzpRefresh();
		});
	} else {
		stopKzpRefresh();
	}
}

const kzpOpenButton = document.getElementById('kzpOpenButton');
if (kzpOpenButton !== null)
	kzpOpenButton.addEventListener('click', toggleKzpPanel);

const kzpAutoSortButton = document.getElementById('kzpAutoSortButton');
if (kzpAutoSortButton !== null)
	kzpAutoSortButton.addEventListener('click', setKzpAutoOrder);

const kzpCloseButton = document.getElementById('kzpCloseButton');
if (kzpCloseButton !== null)
	kzpCloseButton.addEventListener('click', () => {
		if (kzpActive)
			toggleKzpPanel();
	});

function kzpProject(point, coords) {
	if (!point || !Array.isArray(coords) || coords.length < 2)
		return null;

	const pointLat = Array.isArray(point) ? point[0] : point.lat;
	const pointLng = Array.isArray(point) ? point[1] : point.lng;
	const lat0 = pointLat * Math.PI / 180;
	const mPerLat = 111320;
	const mPerLng = 111320 * Math.cos(lat0);
	let total = 0;
	let best = null;

	for (let i = 0; i < coords.length - 1; i++) {
		const a = coords[i];
		const b = coords[i + 1];
		const aLat = Array.isArray(a) ? a[0] : a.lat;
		const aLng = Array.isArray(a) ? a[1] : a.lng;
		const bLat = Array.isArray(b) ? b[0] : b.lat;
		const bLng = Array.isArray(b) ? b[1] : b.lng;
		const ax = (aLng - pointLng) * mPerLng;
		const ay = (aLat - pointLat) * mPerLat;
		const bx = (bLng - pointLng) * mPerLng;
		const by = (bLat - pointLat) * mPerLat;
		const dx = bx - ax;
		const dy = by - ay;
		const len2 = dx * dx + dy * dy;
		let t = len2 > 1e-9 ? -(ax * dx + ay * dy) / len2 : 0;
		t = Math.max(0, Math.min(1, t));
		const cx = ax + t * dx;
		const cy = ay + t * dy;
		const distance = Math.hypot(cx, cy);
		const segmentLength = Math.sqrt(len2);
		if (best === null || distance < best.distance)
			best = { distance: distance, along: total + t * segmentLength };
		total += segmentLength;
	}

	return best === null ? null : { distance: best.distance, along: best.along, total: total };
}

function kzpOrientedCoords(trackId, coords) {
	const startTrack = humpDisplayStart();
	const startCoords = startTrack ? trackCoordinates.get(startTrack) : null;
	let reverse = false;

	if (Array.isArray(startCoords) && startCoords.length >= 2) {
		const first = kzpProject(coords[0], startCoords);
		const last = kzpProject(coords[coords.length - 1], startCoords);
		const firstDistance = first ? first.distance : Infinity;
		const lastDistance = last ? last.distance : Infinity;
		reverse = lastDistance < firstDistance;
	} else {
		// No start track: use the endpoint closest to a junction that
		// contains this track (the hump-side end in normal yard geometry).
		let best = Infinity;
		for (const junction of junctionsById.values()) {
			if (junction.marker === null || !Array.isArray(junction.branches))
				continue;
			if (!junction.branches.includes(trackId))
				continue;
			const ll = junction.marker.getLatLng();
			const first = map.distance(L.latLng(ll.lat, ll.lng), L.latLng(coords[0]));
			const last = map.distance(L.latLng(ll.lat, ll.lng), L.latLng(coords[coords.length - 1]));
			if (first < best) {
				best = first;
				reverse = false;
			}
			if (last < best) {
				best = last;
				reverse = true;
			}
		}
	}

	return reverse ? coords.slice().reverse() : coords;
}

function kzpTrackData(trackId) {
	const coords = trackCoordinates.get(trackId);
	if (!Array.isArray(coords) || coords.length < 2)
		return null;

	const oriented = kzpOrientedCoords(trackId, coords);
	const total = kzpProject(oriented[0], oriented)?.total ?? 0;
	if (total <= 0)
		return null;

	const cars = [];
	let totalCarLength = 0;
	for (const car of allCarData.values()) {
		if (car === null || !Array.isArray(car.position))
			continue;
		const carTrackId = typeof car.trackId === 'string' && car.trackId.length > 0 ? car.trackId : null;
		if (carTrackId !== null && carTrackId !== trackId)
			continue;
		const projection = kzpProject(car.position, oriented);
		if (projection === null || (carTrackId === null && projection.distance > 1.5))
			continue;

		const length = Number(car.length) || 0;
		const nearEnd = Math.max(0, Math.min(total, projection.along - length / 2));
		const farEnd = Math.max(0, Math.min(total, projection.along + length / 2));
		cars.push({ near: nearEnd, far: farEnd, length: length, trainsetId: car.trainsetId });
		totalCarLength += length;
	}
	cars.sort((a, b) => a.near - b.near);

	const segments = [];
	for (const car of cars) {
		const last = segments.length > 0 ? segments[segments.length - 1] : null;
		const sameTrainset = car.trainsetId !== undefined
			&& car.trainsetId !== null
			&& car.trainsetId !== -1
			&& last !== null
			&& last.trainsetId === car.trainsetId;
		const closeEnough = last !== null && car.near - last.far <= 2.0;
		if (sameTrainset || closeEnough) {
			last.near = Math.min(last.near, car.near);
			last.far = Math.max(last.far, car.far);
		} else {
			segments.push({ near: car.near, far: car.far, trainsetId: car.trainsetId });
		}
	}

	const nearest = cars.length > 0 ? cars[0].near : total;
	const free = Math.max(0, Math.min(total, nearest));
	const occupied = Math.max(0, total - free);
	const percent = total > 0 ? Math.min(100, occupied / total * 100) : 0;
	const standard = Math.max(1, standardCarLength);
	const freeCars = Math.floor(free / standard);
	const totalCapacity = Math.floor(total / standard);
	const conditionalCars = Math.ceil(totalCarLength / standard);

	return {
		trackId: trackId,
		name: trackDisplayName(trackId),
		total: total,
		free: free,
		occupied: occupied,
		percent: percent,
		count: cars.length,
		cars: segments,
		freeCars: freeCars,
		conditionalCars: conditionalCars,
		totalCapacity: totalCapacity,
	};
}


function renderKzp() {
	const graph = document.getElementById('kzpGraph');
	if (graph === null)
		return;

	const source = document.getElementById('kzpSource');
	const hint = document.getElementById('kzpHint');
	const footer = document.getElementById('kzpFooter');
	const destinations = kzpOrderedDestinations();
	const start = humpDisplayStart();

	graph.innerHTML = '';
	if (source !== null) {
		const base = start
			? TXT(`Отсчёт от начала пути ${trackDisplayName(start)} · путей: ${destinations.length}`, `Counted from the start track ${trackDisplayName(start)} · tracks: ${destinations.length}`)
			: TXT(`Путь начала не выбран · путей: ${destinations.length}`, `Start track not selected · tracks: ${destinations.length}`);
		source.textContent = TXT(`${base} · ${kzpAutoOrder ? '9→1' : 'вручную'}`, `${base} · ${kzpAutoOrder ? '9→1' : 'manual'}`);
	}
	const autoButton = document.getElementById('kzpAutoSortButton');
	if (autoButton !== null)
		autoButton.classList.toggle('kzpAutoSortActive', kzpAutoOrder);

	if (destinations.length === 0) {
		if (hint !== null) {
			hint.style.display = 'block';
			hint.textContent = TXT('Добавьте пути в блоке «Расформирование (основное)» → «Пути для расформирования». КЗП работает по этим путям.', 'Add tracks in "Hump (main)" → "Destination tracks". KZP uses these tracks.');
		}
		if (footer !== null)
			footer.textContent = '';
		return;
	}

	if (hint !== null)
		hint.style.display = 'none';

	const rows = [];
	for (const trackId of destinations) {
		const row = kzpTrackData(trackId);
		if (row !== null)
			rows.push(row);
	}

	if (rows.length === 0) {
		if (hint !== null) {
			hint.style.display = 'block';
			hint.textContent = TXT('Пути ещё не загружены. Подождите загрузку карты.', 'Tracks are not loaded yet. Wait for the map to load.');
		}
		return;
	}

	for (const row of rows) {
		const item = document.createElement('div');
		item.className = 'kzpItem';
		item.title = TXT(`Свободно ${row.freeCars} усл. до ближайшего вагона · на пути ${row.count} физ. (${row.conditionalCars} усл.) · влезет ещё ${Math.max(0, row.totalCapacity - row.conditionalCars)} усл. · всего ${row.totalCapacity} усл.`, `Free ${row.freeCars} cond. to the nearest car · on track ${row.count} cars (${row.conditionalCars} cond.) · fits ${Math.max(0, row.totalCapacity - row.conditionalCars)} more cond. · total ${row.totalCapacity} cond.`);
		item.addEventListener('click', () => {
			const coords = trackCoordinates.get(row.trackId);
			if (Array.isArray(coords) && coords.length >= 2)
				map.fitBounds(L.latLngBounds(coords), { maxZoom: 16 });
		});

		const name = document.createElement('span');
		name.className = 'kzpName';
		name.textContent = row.name;

		const free = document.createElement('span');
		free.className = 'kzpFree';
		free.textContent = row.freeCars;

		const barWrap = document.createElement('div');
		barWrap.className = 'kzpBarWrap';
		const bar = document.createElement('div');
		bar.className = 'kzpBar';
		barWrap.appendChild(bar);
		for (const car of row.cars) {
			const segment = document.createElement('div');
			segment.className = 'kzpBarCar';
			segment.style.left = `${Math.max(0, Math.min(100, car.near / row.total * 100))}%`;
			segment.style.width = `${Math.max(0.4, Math.min(100, (car.far - car.near) / row.total * 100))}%`;
			barWrap.appendChild(segment);
		}

		const count = document.createElement('span');
		count.className = 'kzpCars';
		count.textContent = TXT(`${row.count} (${row.conditionalCars} усл.)`, `${row.count} (${row.conditionalCars} cond.)`);

		const capacity = document.createElement('span');
		capacity.className = 'kzpCapacity';
		capacity.textContent = row.totalCapacity;

		// How many conditional cars still fit on the track if the gaps between
		// the standing cars are used too: total capacity minus what is on the track.
		const capacityLeft = document.createElement('span');
		capacityLeft.className = 'kzpCapacityLeft';
		capacityLeft.textContent = Math.max(0, row.totalCapacity - row.conditionalCars);

		const move = document.createElement('span');
		move.className = 'kzpMove';
		const up = document.createElement('button');
		up.type = 'button';
		up.className = 'kzpMoveButton';
		up.textContent = '▲';
		up.title = TXT('Переместить выше', 'Move up');
		up.addEventListener('click', event => {
			event.stopPropagation();
			moveKzpTrack(row.trackId, -1);
		});
		const down = document.createElement('button');
		down.type = 'button';
		down.className = 'kzpMoveButton';
		down.textContent = '▼';
		down.title = TXT('Переместить ниже', 'Move down');
		down.addEventListener('click', event => {
			event.stopPropagation();
			moveKzpTrack(row.trackId, 1);
		});
		move.append(up, down);

		item.append(name, free, barWrap, capacityLeft, count, capacity, move);
		graph.appendChild(item);
	}

	if (footer !== null)
		footer.textContent = TXT('Пути берутся из «Расформирования (основное)».', 'Tracks come from "Hump (main)".');
}

function loadHumpAutoSettings() {
	try {
		const raw = localStorage.getItem(HUMP_AUTO_STORAGE_KEY);
		if (!raw)
			return;
		const data = JSON.parse(raw);
		if (data && (data.mode === 'route' || data.mode === 'auto'))
			humpMode = data.mode;
		if (data && typeof data.marksFile === 'string')
			humpMarksFileName = data.marksFile;
		if (data && data.files && typeof data.files === 'object')
			humpAllStationPaths = data.files;
		humpStationPaths = { ...(humpAllStationPaths[humpMarksFileName || ''] || {}) };
		if (humpMarksFileName)
			humpMarksFile = { name: humpMarksFileName };
	} catch (error) {
		console.warn('Failed to load hump auto settings', error);
	}
}

function saveHumpAutoSettings() {
	try {
		localStorage.setItem(HUMP_AUTO_STORAGE_KEY, JSON.stringify({
			mode: humpMode,
			marksFile: humpMarksFileName,
			files: humpAllStationPaths,
		}));
	} catch (error) {
		console.warn('Failed to save hump auto settings', error);
	}
}

function humpAutoMarks() {
	const result = {};
	for (const [station, mark] of destinationMarks) {
		if (mark)
			result[station] = mark;
	}
	return result;
}

function humpDefaultTrackForMark(mark) {
	if (typeof mark !== 'string')
		return '';
	const defaults = {
		'01': 'H1S',
		'02': 'H2S',
		'03': 'H3P',
		'04': 'H4P',
		'05': 'H5S',
		'06': 'H6S',
		'07': 'H7P',
		'08': 'H8P',
		'09': 'H9P',
	};
	const shortName = defaults[mark];
	if (!shortName)
		return '';
	return humpPlan.destinations.find(trackId => trackDisplayName(trackId) === shortName) || '';
}

function applyHumpDefaultMappings() {
	if (humpMarksFile === null)
		return;

	const marks = humpAutoMarks();
	let changed = false;
	for (const [station, mark] of Object.entries(marks)) {
		if (humpStationPaths[station])
			continue;
		const defaultTrack = humpDefaultTrackForMark(mark);
		if (defaultTrack) {
			humpStationPaths[station] = defaultTrack;
			changed = true;
		}
	}
	if (changed) {
		humpAllStationPaths[humpMarksFile.name] = { ...humpStationPaths };
		saveHumpAutoSettings();
		refreshHumpAutoCuts();
	}
}

function renumberHumpAutoCuts() {
	humpAutoCuts.forEach((cut, index) => {
		cut.number = index + 1;
		const cars = Array.isArray(cut.cars) ? cut.cars : [];
		const length = cars.reduce((sum, car) => sum + (Number(car && car.length) || 0), 0);
		cut.carsCount = cars.length;
		cut.conditionalCars = Math.ceil(length / standardCarLength);
	});
}

function deleteHumpAutoCut(cutId) {
	const index = humpAutoCuts.findIndex(item => item.id === cutId);
	if (index < 0)
		return;
	const cuts = humpAutoCuts.map(cut => ({
		...cut,
		cars: Array.isArray(cut.cars) ? cut.cars.slice() : [],
	}));
	const [removed] = cuts.splice(index, 1);
	if (removed && removed.cars.length > 0) {
		if (index > 0 && cuts[index - 1])
			cuts[index - 1].cars.push(...removed.cars);
		else if (cuts.length > 0)
			cuts[0].cars.unshift(...removed.cars);
	}
	humpAutoCuts = cuts;
	renumberHumpAutoCuts();
	renderHumpPanel();
}

function renumberActiveAutoCuts(cuts) {
	if (cuts.length === 0)
		return;
	const activeIds = new Set(humpActiveCuts().map(cut => cut.id));
	const log = humpState && Array.isArray(humpState.log) ? humpState.log : [];
	const pastCount = log.filter(entry => !activeIds.has(entry.id)).length;
	const base = pastCount + 1;
	cuts.forEach((cut, index) => {
		cut.number = base + index;
		cut.cars = Array.isArray(cut.guids) ? cut.guids.length : (Number(cut.cars) || 0);
	});
}

function getActiveCutsForEdit() {
	return humpActiveCuts().map(cut => ({
		...cut,
		guids: Array.isArray(cut.guids) ? cut.guids.slice() : [],
		cars: Array.isArray(cut.guids) ? cut.guids.length : (Number(cut.cars) || 0),
	}));
}

function deleteActiveAutoCut(cutId) {
	if (!(humpIsActive() && humpState && humpState.paused && humpCanControl(humpState)))
		return;
	const cuts = getActiveCutsForEdit();
	const index = cuts.findIndex(item => item.id === cutId);
	if (index <= 0)
		return;
	const [removed] = cuts.splice(index, 1);
	if (removed && removed.guids.length > 0 && cuts[index - 1]) {
		cuts[index - 1].guids.push(...removed.guids);
		cuts[index - 1].cars = cuts[index - 1].guids.length;
	}
	renumberActiveAutoCuts(cuts);
	humpState.cuts = cuts;
	renderHumpPanel();
	sendActiveHumpPlan();
}

function reverseActiveAutoCuts() {
	if (!(humpIsActive() && humpState && humpState.paused && humpCanControl(humpState)))
		return;
	const cuts = getActiveCutsForEdit();
	if (cuts.length <= 1)
		return;
	const reorderAll = humpState.canReorderAll === true;
	let reordered;
	if (reorderAll) {
		reordered = cuts.slice().reverse();
	} else {
		if (cuts.length <= 2)
			return;
		reordered = [cuts[0], ...cuts.slice(1).reverse()];
	}
	renumberActiveAutoCuts(reordered);
	humpState.cuts = reordered;
	renderHumpPanel();
	sendActiveHumpPlan();
}

function splitCutRowsIntoGroups(rows) {
	const groups = [];
	for (const row of rows) {
		const last = groups.length > 0 ? groups[groups.length - 1] : null;
		if (last !== null && last.track === row.track)
			last.rows.push(row);
		else
			groups.push({ track: row.track, rows: [row] });
	}
	return groups;
}

function ensureHumpCutSplitModal() {
	let modal = document.getElementById('humpCutSplitModal');
	if (modal !== null)
		return modal;

	modal = document.createElement('div');
	modal.id = 'humpCutSplitModal';
	modal.className = 'humpSplitModal';
	modal.style.display = 'none';
	modal.innerHTML = `
		<div class="humpSplitDialog">
			<div class="humpSplitHeader">
				<span id="humpSplitTitle"></span>
				<button id="humpSplitClose" type="button" class="humpSplitClose">×</button>
			</div>
			<div class="humpSplitTableWrap">
				<table id="humpSplitTable">
					<thead><tr><th id="humpSplitColCut"></th><th id="humpSplitColCar"></th><th id="humpSplitColTrack"></th></tr></thead>
					<tbody id="humpSplitBody"></tbody>
				</table>
			</div>
			<div class="humpSplitFooter">
				<button id="humpSplitCancel" type="button" class="humpSplitButton"></button>
				<button id="humpSplitSave" type="button" class="humpSplitButton humpSplitSave"></button>
			</div>
		</div>`;
	modal.addEventListener('click', event => {
		if (event.target === modal)
			closeHumpCutSplitModal();
	});
	document.body.appendChild(modal);
	modal.querySelector('#humpSplitClose').addEventListener('click', closeHumpCutSplitModal);
	modal.querySelector('#humpSplitCancel').addEventListener('click', closeHumpCutSplitModal);
	modal.querySelector('#humpSplitSave').addEventListener('click', saveHumpCutSplit);
	return modal;
}

function closeHumpCutSplitModal() {
	const modal = document.getElementById('humpCutSplitModal');
	if (modal !== null)
		modal.style.display = 'none';
	humpCutSplitState = null;
}

function openHumpCutSplit(cutId) {
	if (!cutId)
		return;

	const active = humpIsActive();
	let state = null;
	if (active) {
		if (!(humpIsPaused(humpState) && humpCanControl(humpState)))
			return;
		const planCut = humpActiveCuts().find(cut => cut.id === cutId);
		if (!planCut)
			return;
		const guids = Array.isArray(planCut.guids) ? planCut.guids.slice() : [];
		if (guids.length === 0)
			return;
		state = {
			active: true,
			cutId,
			cutNumber: Number(planCut.number) || 1,
			destinations: humpActiveDestinations().slice(),
			rows: guids.map(guid => ({ guid, track: planCut.track || '', car: null })),
		};
	} else {
		const cut = humpAutoCuts.find(item => item.id === cutId);
		if (!cut)
			return;
		const cars = Array.isArray(cut.cars) ? cut.cars : [];
		if (cars.length === 0)
			return;
		state = {
			active: false,
			cutId,
			cutNumber: Number(cut.number) || 1,
			destinations: humpPlan.destinations.slice(),
			rows: cars.map(car => ({
				guid: car && car.guid ? car.guid : '',
				track: cut.track || '',
				car,
			})),
		};
	}

	humpCutSplitState = state;
	const modal = ensureHumpCutSplitModal();
	modal.style.display = 'flex';
	modal.querySelector('#humpSplitColCut').textContent = TXT('№ отцепа', 'Cut #');
	modal.querySelector('#humpSplitColCar').textContent = TXT('Вагон', 'Car');
	modal.querySelector('#humpSplitColTrack').textContent = TXT('Путь', 'Track');
	modal.querySelector('#humpSplitTitle').textContent = TXT(`Отцеп №${state.cutNumber}: вагоны`, `Cut #${state.cutNumber}: cars`);
	modal.querySelector('#humpSplitCancel').textContent = TXT('Отмена', 'Cancel');
	modal.querySelector('#humpSplitSave').textContent = TXT('Сохранить', 'Save');
	renderHumpCutSplitRows();
}

function renderHumpCutSplitRows() {
	const body = document.getElementById('humpSplitBody');
	const state = humpCutSplitState;
	if (body === null || !state)
		return;

	body.innerHTML = '';
	let groupIndex = -1;
	let lastTrack = null;
	state.rows.forEach((row, index) => {
		if (index === 0 || row.track !== lastTrack)
			groupIndex++;
		lastTrack = row.track;
		const cutNumber = state.cutNumber + groupIndex;

		const tr = document.createElement('tr');
		const cutCell = document.createElement('td');
		cutCell.textContent = cutNumber;
		const carCell = document.createElement('td');
		carCell.textContent = '1';
		const trackCell = document.createElement('td');

		const select = document.createElement('select');
		const emptyOption = document.createElement('option');
		emptyOption.value = '';
		emptyOption.textContent = '—';
		select.appendChild(emptyOption);
		for (const trackId of state.destinations) {
			const option = document.createElement('option');
			option.value = trackId;
			option.textContent = trackDisplayName(trackId);
			select.appendChild(option);
		}
		select.value = state.destinations.includes(row.track) ? row.track : '';
		select.addEventListener('change', () => {
			const newTrack = select.value;
			for (let j = index; j < state.rows.length; j++)
				state.rows[j].track = newTrack;
			renderHumpCutSplitRows();
		});
		trackCell.appendChild(select);

		tr.append(cutCell, carCell, trackCell);
		body.appendChild(tr);
	});
}

function saveHumpCutSplit() {
	const state = humpCutSplitState;
	if (!state)
		return;
	const groups = splitCutRowsIntoGroups(state.rows);

	if (state.active) {
		if (!(humpIsActive() && humpState && humpState.paused && humpCanControl(humpState))) {
			closeHumpCutSplitModal();
			return;
		}
		const cuts = getActiveCutsForEdit();
		const index = cuts.findIndex(cut => cut.id === state.cutId);
		if (index < 0) {
			closeHumpCutSplitModal();
			refreshHumpState();
			return;
		}
		const original = cuts[index];
		const replacement = groups.map((group, groupIndex) => {
			const guids = group.rows.map(row => row.guid);
			if (groupIndex === 0) {
				return {
					...original,
					track: group.track,
					guids,
					cars: guids.length,
				};
			}
			return {
				id: uuidv4(),
				number: (Number(original.number) || 1) + groupIndex,
				track: group.track,
				cars: guids.length,
				length: 0,
				guids,
				conditionalCars: null,
				destination: original.destination || '',
			};
		});
		const newCuts = [...cuts.slice(0, index), ...replacement, ...cuts.slice(index + 1)];
		renumberActiveAutoCuts(newCuts);
		humpState.cuts = newCuts;
		closeHumpCutSplitModal();
		renderHumpPanel();
		sendActiveHumpPlan();
		return;
	}

	const index = humpAutoCuts.findIndex(cut => cut.id === state.cutId);
	if (index < 0) {
		closeHumpCutSplitModal();
		return;
	}
	const original = humpAutoCuts[index];
	const replacement = groups.map((group, groupIndex) => {
		const cars = group.rows.map(row => row.car);
		if (groupIndex === 0) {
			return {
				...original,
				track: group.track,
				cars,
			};
		}
		return {
			id: uuidv4(),
			number: 0,
			destination: original.destination,
			cars,
			track: group.track,
			mark: original.mark || '',
		};
	});
	humpAutoCuts = [
		...humpAutoCuts.slice(0, index),
		...replacement,
		...humpAutoCuts.slice(index + 1),
	];
	renumberHumpAutoCuts();
	closeHumpCutSplitModal();
	renderHumpPanel();
}

function renderHumpAutoTable() {
	const body = document.getElementById('humpAutoTableBody');
	if (body === null)
		return;

	const active = humpIsActive();
	const paused = humpIsPaused(humpState);
	const canControl = humpCanControl(humpState);
	const finished = !active && humpState && humpState.finished;
	const currentCutId = active && humpState ? humpState.currentCutId : null;
	const table = document.getElementById('humpAutoTable');
	const activeCuts = active ? humpActiveCuts() : [];
	const activeById = new Map(activeCuts.map(cut => [cut.id, cut]));

	// While the hump is running every client renders the same list from the
	// server-side run log: planned cut size while waiting/rolling, actual size
	// after the cut has entered its destination track. Before the run (and
	// while preparing the next one) the locally scanned cuts are used.
	let cuts = null;
	if (active && humpState && Array.isArray(humpState.log) && humpState.log.length > 0) {
		cuts = humpState.log.map(entry => {
			const planCut = activeById.get(entry.id) || null;
			return {
				id: entry.id,
				number: entry.number,
				carsCount: entry.cars,
				conditionalCars: entry.conditionalCars,
				track: planCut ? planCut.track : entry.track,
				destination: entry.destination || '',
				planCut: planCut,
			};
		});
	}
	if (cuts === null)
		cuts = humpAutoCuts.map(cut => ({
			...cut,
			carsCount: Array.isArray(cut.cars) ? cut.cars.length : cut.carsCount,
		}));

	body.innerHTML = '';
	if (cuts.length === 0) {
		// After a finished hump the run information is removed for everyone;
		// the log below stays available.
		if (finished && humpAutoCuts.length === 0) {
			if (table !== null)
				table.style.display = 'none';
			return;
		}
		if (table !== null)
			table.style.display = '';
		const row = document.createElement('tr');
		const cell = document.createElement('td');
		cell.colSpan = 5;
		cell.className = 'humpAutoEmpty';
		cell.textContent = TXT('Нажмите «Выбрать поезд» и кликните по вагону состава', 'Press "Select train" and click a car of the train');
		row.appendChild(cell);
		body.appendChild(row);
		return;
	}

	if (table !== null)
		table.style.display = '';

	for (const cut of cuts) {
		const row = document.createElement('tr');
		if (active && cut.id === currentCutId)
			row.className = 'humpCutCurrent';

		const planCut = cut.planCut || null;
		const guids = planCut && Array.isArray(planCut.guids) ? planCut.guids : (Array.isArray(cut.cars) ? cut.cars : []);
		const physicalCars = active
			? (planCut ? (guids.length > 0 ? guids.length : (Number(planCut.cars) || 0)) : Number(cut.carsCount) || 0)
			: guids.length;
		const displayTrack = active ? (planCut ? (planCut.track || '') : (cut.track || '')) : (cut.track || '');
		const displayCars = active ? (planCut ? (Number(planCut.cars) || physicalCars) : cut.carsCount) : cut.carsCount;

		const numberCell = document.createElement('td');
		numberCell.textContent = cut.number;

		const trackCell = document.createElement('td');
		trackCell.textContent = displayTrack ? trackDisplayName(displayTrack) : '—';
		trackCell.title = displayTrack;
		if (!displayTrack)
			trackCell.className = 'humpAutoMissing';

		const countCell = document.createElement('td');
		const conditionalCars = cut.conditionalCars;
		countCell.textContent = (conditionalCars !== null && conditionalCars !== undefined && conditionalCars !== '')
			? TXT(`${displayCars} (${conditionalCars} усл.)`, `${displayCars} (${conditionalCars} cond.)`)
			: displayCars;

		const destinationCell = document.createElement('td');
		destinationCell.textContent = cut.destination || '—';
		if (!active && cut.destination && !humpAutoMarks()[cut.destination])
			destinationCell.className = 'humpAutoMissing';

		const actionCell = document.createElement('td');
		actionCell.className = 'humpAutoActionCol';
		const splitAllowed = !active || (planCut !== null && paused && canControl);
		const split = document.createElement('button');
		split.type = 'button';
		split.className = 'humpAutoSplitButton';
		split.textContent = '✂';
		split.title = splitAllowed
			? TXT('Разделить отцеп по вагонам', 'Split cut by cars')
			: TXT('Разделение отцепов доступно на паузе роспуска', 'Splitting cuts is available while the hump is paused');
		split.disabled = !splitAllowed;
		split.addEventListener('click', () => openHumpCutSplit(cut.id));
		actionCell.appendChild(split);

		const canDelete = !active
			? true
			: (planCut !== null && paused && canControl && planCut.id !== currentCutId);
		if (canDelete) {
			const remove = document.createElement('button');
			remove.type = 'button';
			remove.className = 'humpCutRemove';
			remove.textContent = '×';
			remove.title = TXT('Удалить отцеп', 'Delete cut');
			remove.addEventListener('click', () => {
				if (active)
					deleteActiveAutoCut(cut.id);
				else
					deleteHumpAutoCut(cut.id);
			});
			actionCell.appendChild(remove);
		}

		row.append(numberCell, trackCell, countCell, destinationCell, actionCell);
		const canSelect = active && cut.id !== currentCutId && canControl && planCut !== null;
		if (canSelect) {
			row.classList.add('humpCutSelectable');
			row.title = TXT('Сделать текущим', 'Make current');
			row.addEventListener('click', event => {
				const tag = event.target && event.target.tagName;
				if (tag === 'BUTTON' || tag === 'SELECT' || tag === 'OPTION' || tag === 'INPUT')
					return;
				selectHumpCut(cut.id, false);
			});
		}
		body.appendChild(row);
	}
}

function refreshHumpAutoCuts() {
	const marks = humpAutoMarks();
	const cuts = [];
	for (const car of humpAutoCars) {
		const destination = car.destination || '';
		const last = cuts.length > 0 ? cuts[cuts.length - 1] : null;
		if (last !== null && last.destination === destination) {
			last.cars.push(car);
		} else {
			cuts.push({ id: uuidv4(), destination: destination, cars: [car] });
		}
	}

	const ordered = humpAutoReversed ? [...cuts].reverse() : cuts;
	humpAutoCuts = ordered.map((cut, index) => {
		const length = cut.cars.reduce((sum, car) => sum + (Number(car.length) || 0), 0);
		return {
			id: cut.id,
			number: index + 1,
			destination: cut.destination,
			carsCount: cut.cars.length,
			conditionalCars: Math.ceil(length / standardCarLength),
			cars: cut.cars,
			mark: marks[cut.destination] || '',
			track: humpStationPaths[cut.destination] || '',
		};
	});
	renumberHumpAutoCuts();
}

function setHumpMode(mode) {
	if (humpIsActive() || (mode !== 'route' && mode !== 'auto'))
		return;
	humpMode = mode;
	saveHumpAutoSettings();
	renderHumpPanel();
}

async function prepareTrain(carId) {
	const carData = allCarData.get(carId);
	if (!carData || !carData.guid) {
		showRouteBanner(TXT('Не удалось определить вагон', 'Failed to identify the car'), 'error', 5000);
		return;
	}

	setHumpPrepareMode(false);
	try {
		const url = new URL('/hump/prepare', location);
		url.searchParams.set('guid', carData.guid);
		const response = await fetch(url, { method: 'POST' });
		const data = await response.json().catch(() => null);
		if (!response.ok || (data && data.error))
			throw new Error((data && data.error) || TXT(`Не удалось подготовить состав (${response.status})`, `Failed to prepare the train (${response.status})`));
		showRouteBanner(
			TXT(`Состав подготовлен: ${data.cars} ваг., рукавов ${data.hoses}, тормозов ${data.brakes}.`, `Train prepared: ${data.cars} cars, ${data.hoses} hoses, ${data.brakes} brakes.`) +
			(data.locomotives > 0 ? TXT(' Локомотив оставлен заторможенным.', ' The locomotive brakes are kept applied.') : '') +
			TXT(' Расцепляйте отцепы вручную.', ' Uncouple cuts manually.'),
			'ok', 7000);
	} catch (error) {
		showRouteBanner(error.message, 'error', 7000);
	}
}

function setHumpPrepareMode(enabled) {
	if (enabled) {
		if (humpPickMode !== null)
			setHumpPickMode(null);
		if (humpTrainPickMode)
			setHumpTrainPickMode(false);
		if (humpExtraPickMode !== null)
			setHumpExtraPickMode(null);
		if (routeShiftMode)
			setRouteShiftMode(false);
		if (handbrakeMode)
			toggleHandbrakeMode();
		if (trainInfoMode)
			setTrainInfoMode(false);
	}

	humpPrepareMode = enabled;
	const button = document.getElementById('humpPrepareButton');
	if (button !== null)
		button.classList.toggle('humpActionActive', enabled);
	updateRouteCursor();
	if (enabled) {
		showRouteBanner(
			TXT('Кликните по вагону или локомотиву, чтобы перекрыть рукава и отпустить тормоза', 'Click a car or locomotive to close the hoses and release the brakes') +
			TXT('<span class="routeBanner-hint">Esc — отмена</span>', '<span class="routeBanner-hint">Esc — cancel</span>'),
			'info', 0);
	} else {
		hideRouteBanner();
	}
}

function setHumpTrainPickMode(enabled) {
	if (enabled) {
		if (humpPrepareMode)
			setHumpPrepareMode(false);
		if (humpPickMode !== null)
			setHumpPickMode(null);
		if (routeShiftMode)
			setRouteShiftMode(false);
		if (handbrakeMode)
			toggleHandbrakeMode();
		if (trainInfoMode)
			setTrainInfoMode(false);
	}
	humpTrainPickMode = enabled;
	const button = document.getElementById('humpSelectTrainButton');
	if (button !== null)
		button.classList.toggle('humpActionActive', enabled);
	updateRouteCursor();
	if (enabled) {
		showRouteBanner(
			TXT('Кликните по вагону состава, который нужно расформировать', 'Click a car of the train to hump') +
			TXT('<span class="routeBanner-hint">Esc — отмена</span>', '<span class="routeBanner-hint">Esc — cancel</span>'),
			'info', 0);
	} else {
		hideRouteBanner();
	}
}

async function selectHumpTrain(carId) {
	const carData = allCarData.get(carId);
	if (!carData || !carData.guid) {
		showRouteBanner(TXT('Не удалось определить вагон', 'Failed to identify the car'), 'error', 5000);
		return;
	}

	setHumpTrainPickMode(false);
	try {
		const url = new URL('/hump/train', location);
		url.searchParams.set('guid', carData.guid);
		if (humpPlan.start)
			url.searchParams.set('start', humpPlan.start);
		if (humpPlan.destinations.length > 0)
			url.searchParams.set('to', humpPlan.destinations[0]);

		const response = await fetch(url);
		if (!response.ok)
			throw new Error(TXT(`Не удалось прочитать состав (${response.status})`, `Failed to read the train (${response.status})`));
		const data = await response.json();
		if (data && data.error)
			throw new Error(data.error);
		humpAutoCars = Array.isArray(data.cars) ? data.cars : [];
		humpAutoReversed = false;
		refreshHumpAutoCuts();
		renderHumpPanel();
		showRouteBanner(TXT(`Состав считан: ${humpAutoCars.length} ваг., ${humpAutoCuts.length} отцепов`, `Train read: ${humpAutoCars.length} cars, ${humpAutoCuts.length} cuts`), 'ok', 5000);
	} catch (error) {
		showRouteBanner(error.message, 'error', 7000);
	}
}

function reverseHumpAutoCuts() {
	if (humpIsActive()) {
		reverseActiveAutoCuts();
		return;
	}
	if (humpAutoCuts.length === 0)
		return;
	humpAutoReversed = !humpAutoReversed;
	humpAutoCuts = humpAutoCuts.slice().reverse();
	renumberHumpAutoCuts();
	renderHumpPanel();
}

function humpAutoPlanPayload() {
	return {
		start: humpPlan.start || '',
		destinations: humpPlan.destinations.slice(),
		cuts: humpAutoCuts.map(cut => ({
			id: cut.id,
			number: cut.number,
			track: cut.track,
			cars: cut.carsCount,
			length: Array.isArray(cut.cars)
				? cut.cars.reduce((sum, car) => sum + (Number(car && car.length) || 0), 0)
				: 0,
			destination: cut.destination || '',
			guids: Array.isArray(cut.cars)
				? cut.cars.map(car => car && car.guid).filter(guid => typeof guid === 'string' && guid.length > 0)
				: [],
		})),
	};
}

function currentHumpPayload() {
	return humpMode === 'auto' ? humpAutoPlanPayload() : humpPlanPayload();
}

const humpPrepareButton = document.getElementById('humpPrepareButton');
if (humpPrepareButton !== null)
	humpPrepareButton.addEventListener('click', () => setHumpPrepareMode(!humpPrepareMode));

const humpPickStartButton = document.getElementById('humpPickStartButton');
if (humpPickStartButton !== null)
	humpPickStartButton.addEventListener('click', () => setHumpPickMode(humpPickMode === 'start' ? null : 'start'));

const humpPickDestButton = document.getElementById('humpPickDestButton');
if (humpPickDestButton !== null)
	humpPickDestButton.addEventListener('click', () => setHumpPickMode(humpPickMode === 'dest' ? null : 'dest'));

const humpAddTailButton = document.getElementById('humpAddTailButton');
if (humpAddTailButton !== null)
	humpAddTailButton.addEventListener('click', () => addHumpCut(false));

const humpAddHeadButton = document.getElementById('humpAddHeadButton');
if (humpAddHeadButton !== null)
	humpAddHeadButton.addEventListener('click', () => addHumpCut(true));

const humpRunButton = document.getElementById('humpRunButton');
if (humpRunButton !== null)
	humpRunButton.addEventListener('click', toggleHumpRun);

const humpPauseButton = document.getElementById('humpPauseButton');
if (humpPauseButton !== null)
	humpPauseButton.addEventListener('click', () => toggleHumpPause(false));

const humpModeRouteButton = document.getElementById('humpModeRouteButton');
if (humpModeRouteButton !== null)
	humpModeRouteButton.addEventListener('click', () => setHumpMode('route'));

const humpModeAutoButton = document.getElementById('humpModeAutoButton');
if (humpModeAutoButton !== null)
	humpModeAutoButton.addEventListener('click', () => setHumpMode('auto'));

const humpOperationsToggle = document.getElementById('humpOperationsToggle');
if (humpOperationsToggle !== null)
	humpOperationsToggle.addEventListener('click', () => {
		humpOperationsOpen = !humpOperationsOpen;
		renderHumpPanel();
	});

const humpAssignmentsToggle = document.getElementById('humpAssignmentsToggle');
if (humpAssignmentsToggle !== null)
	humpAssignmentsToggle.addEventListener('click', () => {
		humpAssignmentsOpen = !humpAssignmentsOpen;
		renderHumpPanel();
	});

const humpSelectTrainButton = document.getElementById('humpSelectTrainButton');
if (humpSelectTrainButton !== null)
	humpSelectTrainButton.addEventListener('click', () => setHumpTrainPickMode(!humpTrainPickMode));

const humpReverseTrainButton = document.getElementById('humpReverseTrainButton');
if (humpReverseTrainButton !== null)
	humpReverseTrainButton.addEventListener('click', reverseHumpAutoCuts);

const humpExtraToggle = document.getElementById('humpExtraToggle');
if (humpExtraToggle !== null)
	humpExtraToggle.addEventListener('click', () => {
		humpExtraOpen = !humpExtraOpen;
		renderHumpExtraPanel();
	});

const humpExtraPickStartButton = document.getElementById('humpExtraPickStartButton');
if (humpExtraPickStartButton !== null)
	humpExtraPickStartButton.addEventListener('click', () => setHumpExtraPickMode(humpExtraPickMode === 'start' ? null : 'start'));

const humpExtraPickDestButton = document.getElementById('humpExtraPickDestButton');
if (humpExtraPickDestButton !== null)
	humpExtraPickDestButton.addEventListener('click', () => setHumpExtraPickMode(humpExtraPickMode === 'dest' ? null : 'dest'));

const humpExtraAddTailButton = document.getElementById('humpExtraAddTailButton');
if (humpExtraAddTailButton !== null)
	humpExtraAddTailButton.addEventListener('click', () => addHumpExtraCut(false));

const humpExtraAddHeadButton = document.getElementById('humpExtraAddHeadButton');
if (humpExtraAddHeadButton !== null)
	humpExtraAddHeadButton.addEventListener('click', () => addHumpExtraCut(true));

const humpExtraRunButton = document.getElementById('humpExtraRunButton');
if (humpExtraRunButton !== null)
	humpExtraRunButton.addEventListener('click', toggleHumpExtraRun);

const humpExtraPauseButton = document.getElementById('humpExtraPauseButton');
if (humpExtraPauseButton !== null)
	humpExtraPauseButton.addEventListener('click', () => toggleHumpPause(true));

setTimeout(() => {
	loadHumpSettings();
	loadHumpAutoSettings();
	loadHumpExtraSettings();
	refreshModSettings();
	renderHumpPanel();
	renderHumpExtraPanel();
	refreshHumpState();
	refreshHumpExtraState();
	renderKzp();
	loadDestinationFiles().then(() => {
		applyHumpDefaultMappings();
		renderDestinationTable();
		renderHumpPanel();
	});
}, 0);
if (typeof tracksReady !== 'undefined' && tracksReady && typeof tracksReady.then === 'function')
	tracksReady.then(() => {
		updateHumpHighlights();
		updateHumpExtraHighlights();
		if (kzpActive)
			renderKzp();
	}).catch(() => {});

/////////////////////
// route setting

const routeBanner = document.getElementById('routeBanner');
let routeBannerTimeout;
let routeStartTrackId = null;
let routeStartHighlight = null;
let routeHighlight = [];
let routeHighlightTimeout;
let routeFlashSeenId = null;
let routeShiftMode = false;
let routeShiftKeyDown = false;
let handbrakeMode = false;
let handbrakeKeyDown = false;
let trainInfoMode = false;
const TRAIN_INFO_CONDITIONAL_KEY = 'gorka.traininfo.conditional.v1';
let trainInfoConditional = false;
let trainInfoLastData = null;
try {
	trainInfoConditional = localStorage.getItem(TRAIN_INFO_CONDITIONAL_KEY) === '1';
} catch (error) {
	console.warn('Failed to load train info setting', error);
}

// Put the Shift-mode button into the sidebar tab strip itself (between the
// Loco control and Settings tabs). The sidebar API's "button" tab opens a
// click handler instead of a pane, so no extra panel is created.
sidebar.addPanel({
	id: 'routeShiftTab',
	tab: '<i class="fas fa-route"></i>',
	title: TXT('Установка маршрута (shift)', 'Route mode (Shift)'),
	button: toggleRouteShiftMode,
});

// Handbrake mode tab: click a car on the map to apply/release its handbrake.
sidebar.addPanel({
	id: 'handbrakeTab',
	tab: '<i class="fas fa-stop-circle"></i>',
	title: TXT('Ручной тормоз (ctrl)', 'Handbrake (Ctrl)'),
	button: toggleHandbrakeMode,
});

// Train information tab: click "Рассчитать", then pick a car on the map to
// get a per-destination summary of its coupled consist (without locomotives).
sidebar.addPanel({
	id: 'trainInfoTab',
	tab: '<i class="fas fa-info-circle"></i>',
	title: TXT('Информация о поезде', 'Train info'),
	pane: TXT(`<div id="trainInfoPane">
		<button id="trainInfoCalculateButton" type="button">Рассчитать</button>
		<div id="trainInfoHint">Нажмите «Рассчитать», затем выберите вагон на карте. Локомотивы не учитываются.</div>
		<label id="trainInfoConditionalLabel"><input id="trainInfoConditionalToggle" type="checkbox"> Считать условную длину</label>
		<table id="trainInfoTable">
			<thead><tr><th>Назн</th><th>Кол-во в.</th><th>Масса</th><th id="trainInfoLengthHeader">Длина</th><th>Стоим.</th></tr></thead>
			<tbody id="trainInfoTableBody"></tbody>
		</table>
	</div>`, `<div id="trainInfoPane">
		<button id="trainInfoCalculateButton" type="button">Calculate</button>
		<div id="trainInfoHint">Press "Calculate", then pick a car on the map. Locomotives are not counted.</div>
		<label id="trainInfoConditionalLabel"><input id="trainInfoConditionalToggle" type="checkbox"> Show conditional length</label>
		<table id="trainInfoTable">
			<thead><tr><th>Dest</th><th>Cars</th><th>Mass</th><th id="trainInfoLengthHeader">Length</th><th>Value</th></tr></thead>
			<tbody id="trainInfoTableBody"></tbody>
		</table>
	</div>`),
});

const routeShiftTabLink = document.querySelector('.leaflet-sidebar-tabs a[href="#routeShiftTab"]');
const routeShiftTab = routeShiftTabLink !== null ? routeShiftTabLink.parentElement : null;
const handbrakeTabLink = document.querySelector('.leaflet-sidebar-tabs a[href="#handbrakeTab"]');
const handbrakeTab = handbrakeTabLink !== null ? handbrakeTabLink.parentElement : null;
const trainInfoTabLink = document.querySelector('.leaflet-sidebar-tabs a[href="#trainInfoTab"]');
const trainInfoTab = trainInfoTabLink !== null ? trainInfoTabLink.parentElement : null;
const humpTabLink = document.querySelector('.leaflet-sidebar-tabs a[href="#humpTab"]');
const humpTab = humpTabLink !== null ? humpTabLink.parentElement : null;
const settingsTabLink = document.querySelector('.leaflet-sidebar-tabs a[href="#settingsTab"]');
if (routeShiftTab !== null && settingsTabLink !== null)
	settingsTabLink.parentElement.parentElement.insertBefore(routeShiftTab, settingsTabLink.parentElement);
if (handbrakeTab !== null && settingsTabLink !== null)
	settingsTabLink.parentElement.parentElement.insertBefore(handbrakeTab, settingsTabLink.parentElement);
if (trainInfoTab !== null && settingsTabLink !== null)
	settingsTabLink.parentElement.parentElement.insertBefore(trainInfoTab, settingsTabLink.parentElement);
if (humpTab !== null && settingsTabLink !== null)
	settingsTabLink.parentElement.parentElement.insertBefore(humpTab, settingsTabLink.parentElement);

// Destination marks: station -> track/road number (01..99). Stored locally
// in the browser; the number is drawn next to the car ID on the map.
const DESTINATION_STORAGE_KEY = 'gorka.destinationMarks.v1';
let destinationMarks = new Map();
let customStations = [];
let gameStations = [];
let destinationDisplayMode = 'mark';
let destinationFiles = [];
let pendingDeleteName = null;
let pendingDeleteButton = null;
let pendingDeleteTimer;

function loadDestinationSettings() {
	try {
		const raw = localStorage.getItem(DESTINATION_STORAGE_KEY);
		if (!raw)
			return;
		const data = JSON.parse(raw);
		if (data && data.marks && typeof data.marks === 'object')
			destinationMarks = new Map(Object.entries(data.marks));
		if (data && Array.isArray(data.customStations))
			customStations = data.customStations.filter(name => typeof name === 'string' && name.length > 0);
		if (data && (data.mode === 'station' || data.mode === 'mark' || data.mode === 'carNumber'))
			destinationDisplayMode = data.mode;
		else if (data && data.enabled === false)
			destinationDisplayMode = 'carNumber';
	} catch (error) {
		console.warn('Failed to load destination marks', error);
	}
}

function saveDestinationSettings() {
	try {
		localStorage.setItem(DESTINATION_STORAGE_KEY, JSON.stringify({
			mode: destinationDisplayMode,
			marks: Object.fromEntries(destinationMarks),
			customStations: customStations,
		}));
	} catch (error) {
		console.warn('Failed to save destination marks', error);
	}
}

function refreshAllDestinationMarks() {
	for (const carId of allCarData.keys())
		updateCarMarker(carId);
}

function destinationSettingsPayload() {
	return {
		mode: destinationDisplayMode,
		marks: Object.fromEntries(destinationMarks),
		customStations: customStations,
	};
}

function resetPendingDestinationDelete() {
	clearTimeout(pendingDeleteTimer);
	if (pendingDeleteButton !== null) {
		pendingDeleteButton.textContent = TXT('Удалить', 'Delete');
		pendingDeleteButton.classList.remove('destinationDeleteArmed');
	}
	pendingDeleteName = null;
	pendingDeleteButton = null;
}

function handleDestinationDeleteClick(name, button) {
	if (pendingDeleteName === name && pendingDeleteButton === button) {
		resetPendingDestinationDelete();
		deleteDestinationFile(name);
		return;
	}

	resetPendingDestinationDelete();
	pendingDeleteName = name;
	pendingDeleteButton = button;
	button.textContent = TXT('Уверены?', 'Are you sure?');
	button.classList.add('destinationDeleteArmed');
	pendingDeleteTimer = setTimeout(resetPendingDestinationDelete, 4000);
}

function deleteDestinationFile(name) {
	const url = new URL('/destination/delete', location);
	url.searchParams.set('name', name);

	fetch(url, { method: 'POST' })
		.then(response => {
			if (response.status === 403)
				throw new Error(TXT('Недостаточно прав: нужно право переключения стрелок', 'Insufficient permissions: junction switching is required'));
			if (!response.ok)
				throw new Error(TXT(`Не удалось удалить файл (${response.status})`, `Failed to delete the file (${response.status})`));
			showRouteBanner(TXT(`Файл <b>${name}</b> удалён`, `File <b>${name}</b> deleted`), 'ok', 3500);
			return loadDestinationFiles();
		})
		.catch(error => showRouteBanner(error.message, 'error', 6000));
}

function renderDestinationFiles() {
	const container = document.getElementById('destinationFileList');
	if (!container)
		return;

	container.innerHTML = '';
	if (destinationFiles.length === 0) {
		const empty = document.createElement('div');
		empty.className = 'destinationFileEmpty';
		empty.textContent = TXT('Пока нет сохранённых разметок', 'No saved markings yet');
		container.appendChild(empty);
		return;
	}

	for (const file of destinationFiles) {
		const row = document.createElement('div');
		row.className = 'destinationFileRow';

		const name = document.createElement('span');
		name.className = 'destinationFileName';
		name.textContent = file.name;
		name.title = file.name;

		const copyButton = document.createElement('button');
		copyButton.type = 'button';
		copyButton.className = 'destinationFileButton';
		copyButton.textContent = TXT('Скопировать', 'Copy');
		copyButton.addEventListener('click', () => copyDestinationFile(file.name));

		const deleteButton = document.createElement('button');
		deleteButton.type = 'button';
		deleteButton.className = 'destinationFileButton destinationDeleteButton';
		deleteButton.textContent = TXT('Удалить', 'Delete');
		deleteButton.addEventListener('click', () => handleDestinationDeleteClick(file.name, deleteButton));

		row.append(name, copyButton, deleteButton);
		container.appendChild(row);
	}
}

function loadDestinationFiles() {
	return fetch(new URL('/destination/files', location))
		.then(response => {
			if (!response.ok)
				throw new Error(TXT(`Не удалось получить список файлов (${response.status})`, `Failed to get the file list (${response.status})`));
			return response.json();
		})
		.then(files => {
			destinationFiles = Array.isArray(files) ? files : [];
			renderDestinationFiles();
		})
		.catch(error => {
			console.warn('Failed to load destination files', error);
			destinationFiles = [];
			renderDestinationFiles();
		});
}

function saveDestinationFile() {
	const nameInput = document.getElementById('destinationSaveName');
	const name = nameInput !== null ? nameInput.value.trim() : '';

	const button = document.getElementById('destinationSaveButton');
	if (button !== null)
		button.disabled = true;

	const payload = destinationSettingsPayload();
	// The name is optional: when it is empty, the server generates a
	// timestamp-based file name so a single click is enough to save.
	if (name)
		payload.name = name;

	fetch(new URL('/destination/save', location), {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(payload),
	})
		.then(async response => {
			if (response.status === 403)
				throw new Error(TXT('Недостаточно прав: нужно право переключения стрелок', 'Insufficient permissions: junction switching is required'));
			if (response.status === 409)
				throw new Error(TXT('Файл с таким названием уже есть — удалите его или введите другое', 'A file with this name already exists — delete it or enter another name'));
			if (!response.ok)
				throw new Error(TXT(`Не удалось сохранить разметку (${response.status})`, `Failed to save the marking (${response.status})`));
			const data = await response.json();
			if (nameInput !== null)
				nameInput.value = '';
			showRouteBanner(TXT(`Разметка сохранена: <b>${data.name}</b>`, `Marking saved: <b>${data.name}</b>`), 'ok', 4000);
			return loadDestinationFiles();
		})
		.catch(error => showRouteBanner(error.message, 'error', 6000))
		.finally(() => {
			if (button !== null)
				button.disabled = false;
		});
}

function copyDestinationFile(name) {
	const url = new URL('/destination/file', location);
	url.searchParams.set('name', name);

	fetch(url)
		.then(response => {
			if (!response.ok)
				throw new Error(TXT(`Не удалось прочитать файл (${response.status})`, `Failed to read the file (${response.status})`));
			return response.json();
		})
		.then(data => {
			if (!data || typeof data !== 'object' || Array.isArray(data))
				throw new Error(TXT('Некорректный файл разметки', 'Invalid marking file'));

			const marks = {};
			if (data.marks && typeof data.marks === 'object') {
				for (const [key, value] of Object.entries(data.marks)) {
					if (typeof key === 'string' && key.length > 0
						&& typeof value === 'string' && /^\d{2}$/.test(value))
						marks[key] = value;
				}
			}

			destinationMarks = new Map(Object.entries(marks));
			customStations = Array.isArray(data.customStations)
				? data.customStations.filter(item => typeof item === 'string' && item.length > 0)
				: [];
			if (data.mode === 'station' || data.mode === 'mark' || data.mode === 'carNumber')
				destinationDisplayMode = data.mode;

			humpMarksFile = { name: name };
			humpMarksFileName = name;
			humpStationPaths = { ...(humpAllStationPaths[name] || {}) };

			const filePaths = data.stationPaths && typeof data.stationPaths === 'object' ? data.stationPaths : {};
			const shortToTrack = new Map();
			for (const trackId of humpPlan.destinations)
				shortToTrack.set(trackDisplayName(trackId), trackId);
			for (const [station, value] of Object.entries(filePaths)) {
				if (typeof value !== 'string' || value.length === 0)
					continue;
				if (humpPlan.destinations.includes(value))
					humpStationPaths[station] = value;
				else if (shortToTrack.has(value))
					humpStationPaths[station] = shortToTrack.get(value);
			}
			humpAllStationPaths[name] = { ...humpStationPaths };
			applyHumpDefaultMappings();
			saveHumpAutoSettings();
			refreshHumpAutoCuts();

			saveDestinationSettings();
			const select = document.getElementById('destinationMode');
			if (select !== null)
				select.value = destinationDisplayMode;
			renderDestinationTable();
			refreshAllDestinationMarks();
			renderHumpPanel();
			showRouteBanner(TXT(`Разметка загружена из <b>${name}</b>`, `Marking loaded from <b>${name}</b>`), 'ok', 4000);
		})
		.catch(error => showRouteBanner(error.message, 'error', 6000));
}

function destinationMarkOptions(selected) {
	let html = '<option value="">—</option>';
	for (let i = 1; i <= 99; i++) {
		const value = String(i).padStart(2, '0');
		html += `<option value="${value}"${value === selected ? ' selected' : ''}>${value}</option>`;
	}
	return html;
}

function destinationPathCell(stationId) {
	const cell = document.createElement('td');
	const select = document.createElement('select');
	const empty = document.createElement('option');
	empty.value = '';
	empty.textContent = '—';
	select.appendChild(empty);
	for (const trackId of humpPlan.destinations) {
		const option = document.createElement('option');
		option.value = trackId;
		option.textContent = trackDisplayName(trackId);
		select.appendChild(option);
	}
	select.value = humpStationPaths[stationId] || '';
	select.disabled = humpIsActive();
	select.addEventListener('change', () => {
		humpStationPaths[stationId] = select.value;
		humpAllStationPaths[humpMarksFileName || ''] = { ...humpStationPaths };
		saveHumpAutoSettings();
		refreshHumpAutoCuts();
		renderHumpAutoTable();
	});
	cell.appendChild(select);
	return cell;
}

function renderDestinationTable() {
	const body = document.getElementById('destinationTableBody');
	if (!body)
		return;

	body.innerHTML = '';
	const gameIds = new Set(gameStations.map(station => station.id));

	for (const station of gameStations) {
		const row = document.createElement('tr');
		const nameCell = document.createElement('td');
		nameCell.textContent = station.id;
		nameCell.title = station.name ? `${station.name} (${station.id})` : station.id;

		const markCell = document.createElement('td');
		const select = document.createElement('select');
		const oldMark = destinationMarks.get(station.id) || '';
		select.innerHTML = destinationMarkOptions(oldMark);
		select.addEventListener('change', () => {
			const oldDefault = humpDefaultTrackForMark(oldMark);
			setDestinationMark(station.id, select.value);
			if (!humpStationPaths[station.id] || humpStationPaths[station.id] === oldDefault) {
				humpStationPaths[station.id] = humpDefaultTrackForMark(select.value);
				humpAllStationPaths[humpMarksFileName || ''] = { ...humpStationPaths };
				saveHumpAutoSettings();
				refreshHumpAutoCuts();
			}
			renderDestinationTable();
			renderHumpAutoTable();
		});
		markCell.appendChild(select);

		row.append(nameCell, markCell, destinationPathCell(station.id));
		body.appendChild(row);
	}

	for (const name of customStations) {
		if (gameIds.has(name))
			continue;

		const row = document.createElement('tr');
		const nameCell = document.createElement('td');
		nameCell.textContent = name;

		const removeButton = document.createElement('button');
		removeButton.type = 'button';
		removeButton.classList.add('destinationRemoveButton');
		removeButton.textContent = '×';
		removeButton.title = TXT('Удалить станцию', 'Delete station');
		removeButton.addEventListener('click', () => removeCustomStation(name));
		nameCell.appendChild(removeButton);

		const markCell = document.createElement('td');
		const select = document.createElement('select');
		const oldMark = destinationMarks.get(name) || '';
		select.innerHTML = destinationMarkOptions(oldMark);
		select.addEventListener('change', () => {
			const oldDefault = humpDefaultTrackForMark(oldMark);
			setDestinationMark(name, select.value);
			if (!humpStationPaths[name] || humpStationPaths[name] === oldDefault) {
				humpStationPaths[name] = humpDefaultTrackForMark(select.value);
				humpAllStationPaths[humpMarksFileName || ''] = { ...humpStationPaths };
				saveHumpAutoSettings();
				refreshHumpAutoCuts();
			}
			renderDestinationTable();
			renderHumpAutoTable();
		});
		markCell.appendChild(select);

		row.append(nameCell, markCell, destinationPathCell(name));
		body.appendChild(row);
	}
}

function setDestinationMark(stationKey, mark) {
	if (mark)
		destinationMarks.set(stationKey, mark);
	else
		destinationMarks.delete(stationKey);

	saveDestinationSettings();
	refreshDestinationMarks(stationKey);
}

function refreshDestinationMarks(stationKey) {
	for (const [carId, carData] of allCarData) {
		const destinationTrack = destinationTrackForCar(carId);
		const destinationYard = carData.destinationYardId
			|| (destinationTrack ? destinationTrack.split('-')[0] : null);
		if (destinationYard === stationKey)
			updateCarMarker(carId);
	}
}

function removeCustomStation(name) {
	customStations = customStations.filter(station => station !== name);
	destinationMarks.delete(name);
	saveDestinationSettings();
	renderDestinationTable();
	refreshDestinationMarks(name);
}

function destinationTrackForCar(carId) {
	const jobId = carJobIds.get(carId);
	if (!jobId)
		return null;
	const job = allJobData.get(jobId);
	if (!job || !Array.isArray(job.tasks))
		return null;

	for (let i = job.tasks.length - 1; i >= 0; i--) {
		const task = job.tasks[i];
		if (task && task.destinationTrack && Array.isArray(task.cars) && task.cars.includes(carId))
			return task.destinationTrack;
	}

	const lastTask = job.tasks[job.tasks.length - 1];
	return lastTask ? lastTask.destinationTrack : null;
}

loadDestinationSettings();
renderDestinationTable();

const destinationModeSelect = document.getElementById('destinationMode');
if (destinationModeSelect !== null) {
	destinationModeSelect.value = destinationDisplayMode;
	destinationModeSelect.addEventListener('change', () => {
		destinationDisplayMode = destinationModeSelect.value;
		saveDestinationSettings();
		refreshAllDestinationMarks();
	});
}

const destinationSaveButton = document.getElementById('destinationSaveButton');
if (destinationSaveButton !== null)
	destinationSaveButton.addEventListener('click', saveDestinationFile);
const destinationSaveName = document.getElementById('destinationSaveName');
if (destinationSaveName !== null)
	destinationSaveName.addEventListener('keydown', event => {
		if (event.key === 'Enter') {
			event.preventDefault();
			saveDestinationFile();
		}
	});

loadDestinationFiles();
sidebar.on('content', e => {
	if (e.id === 'humpTab') {
		loadDestinationFiles();
		renderDestinationTable();
		refreshHumpExtraState();
	}
});

fetch(new URL('/stations', location))
	.then(response => response.json())
	.then(stations => {
		gameStations = Array.isArray(stations) ? stations : [];
		renderDestinationTable();
	})
	.catch(error => console.warn('Failed to load stations', error));

/////////////////////
// train information

let trainInfoRequestId = 0;

function setTrainInfoMode(enabled) {
	if (enabled) {
		if (humpPrepareMode)
			setHumpPrepareMode(false);
		if (humpExtraPickMode !== null)
			setHumpExtraPickMode(null);
		if (humpTrainPickMode)
			setHumpTrainPickMode(false);
		if (humpPickMode !== null)
			setHumpPickMode(null);
		if (routeShiftMode) {
			setRouteShiftMode(false);
			clearRouteSelection();
			hideRouteBanner();
		}
		if (handbrakeMode)
			toggleHandbrakeMode();
	}

	trainInfoMode = enabled;

	const button = document.getElementById('trainInfoCalculateButton');
	if (button !== null)
		button.classList.toggle('trainInfoActive', enabled);

	const hint = document.getElementById('trainInfoHint');
	if (hint !== null) {
		hint.textContent = enabled
			? TXT('Кликните по вагону на карте, чтобы рассчитать состав.', 'Click a car on the map to calculate the train.')
			: TXT('Нажмите «Рассчитать», затем выберите вагон на карте. Локомотивы не учитываются.', 'Press "Calculate", then pick a car on the map. Locomotives are not counted.');
	}

	if (enabled) {
		refreshModSettings().then(() => {
			if (trainInfoLastData !== null)
				renderTrainInfo(trainInfoLastData);
		});
	}

	updateRouteCursor();
}

function toggleTrainInfoMode() {
	setTrainInfoMode(!trainInfoMode);
}

function formatTrainInfoNumber(value, currency) {
	const number = typeof value === 'number' && Number.isFinite(value) ? value : 0;
	const formatted = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 }).format(number);
	return currency ? `$${formatted}` : formatted;
}

function formatTrainInfoLength(value) {
	if (!trainInfoConditional)
		return formatTrainInfoNumber(value, false);
	const number = (typeof value === 'number' && Number.isFinite(value) ? value : 0) / Math.max(1, standardCarLength);
	return new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 }).format(number);
}

function trainInfoCell(text, className) {
	const cell = document.createElement('td');
	cell.textContent = text;
	if (className)
		cell.className = className;
	return cell;
}

function appendTrainInfoRow(body, station, count, mass, length, value, className) {
	const row = document.createElement('tr');
	if (className)
		row.className = className;
	row.append(
		trainInfoCell(station, 'trainInfoStation'),
		trainInfoCell(formatTrainInfoNumber(count, false)),
		trainInfoCell(formatTrainInfoNumber(mass, false)),
		trainInfoCell(formatTrainInfoLength(length)),
		trainInfoCell(formatTrainInfoNumber(value, true)));
	body.appendChild(row);
}

function renderTrainInfo(data) {
	const body = document.getElementById('trainInfoTableBody');
	if (!body)
		return;

	trainInfoLastData = data;
	body.innerHTML = '';

	const lengthHeader = document.getElementById('trainInfoLengthHeader');
	if (lengthHeader !== null)
		lengthHeader.textContent = trainInfoConditional ? TXT('Длина, усл.', 'Length, cond.') : TXT('Длина', 'Length');

	const rows = data && Array.isArray(data.rows) ? data.rows : [];
	for (const row of rows)
		appendTrainInfoRow(body, row.station || '—', row.count, row.mass, row.length, row.value);

	const totals = data && data.totals
		? data.totals
		: { count: 0, mass: 0, length: 0, value: 0 };
	appendTrainInfoRow(body, TXT('Итог', 'Total'), totals.count, totals.mass, totals.length, totals.value, 'trainInfoTotalRow');

	const hint = document.getElementById('trainInfoHint');
	if (hint !== null)
		hint.textContent = TXT('Состав рассчитан. Кликните по другому вагону, чтобы обновить таблицу.', 'Train calculated. Click another car to update the table.');
}

function calculateTrainInfo(carId) {
	const carData = allCarData.get(carId);
	if (!carData || !carData.guid) {
		console.warn(`No GUID for car ${carId}`);
		return;
	}

	const requestId = ++trainInfoRequestId;
	const url = new URL('/traininfo', location);
	url.searchParams.set('guid', carData.guid);

	fetch(url)
		.then(response => {
			if (!response.ok)
				throw new Error(TXT(`Не удалось рассчитать состав (${response.status})`, `Failed to calculate the train (${response.status})`));
			return response.json();
		})
		.then(data => {
			if (requestId !== trainInfoRequestId)
				return;
			renderTrainInfo(data);
		})
		.catch(error => {
			if (requestId !== trainInfoRequestId)
				return;
			showRouteBanner(error.message, 'error', 6000);
		});
}

const trainInfoCalculateButton = document.getElementById('trainInfoCalculateButton');
if (trainInfoCalculateButton !== null)
	trainInfoCalculateButton.addEventListener('click', toggleTrainInfoMode);

const trainInfoConditionalToggle = document.getElementById('trainInfoConditionalToggle');
if (trainInfoConditionalToggle !== null) {
	trainInfoConditionalToggle.checked = trainInfoConditional;
	trainInfoConditionalToggle.addEventListener('change', () => {
		trainInfoConditional = trainInfoConditionalToggle.checked;
		try {
			localStorage.setItem(TRAIN_INFO_CONDITIONAL_KEY, trainInfoConditional ? '1' : '0');
		} catch (error) {
			console.warn('Failed to save train info setting', error);
		}
		if (trainInfoLastData !== null)
			renderTrainInfo(trainInfoLastData);
	});
}

sidebar.on('content', e => {
	if (e.id === 'humpTab') {
		if (routeShiftMode) {
			setRouteShiftMode(false);
			clearRouteSelection();
			hideRouteBanner();
		}
		if (handbrakeMode)
			toggleHandbrakeMode();
		if (trainInfoMode)
			setTrainInfoMode(false);
		return;
	}
	if (e.id === 'trainInfoTab') {
		if (routeShiftMode) {
			setRouteShiftMode(false);
			clearRouteSelection();
			hideRouteBanner();
		}
		if (handbrakeMode)
			toggleHandbrakeMode();
		return;
	}
	if (humpPrepareMode)
		setHumpPrepareMode(false);
	if (humpPickMode !== null)
		setHumpPickMode(null);
	if (humpTrainPickMode)
		setHumpTrainPickMode(false);
	if (trainInfoMode)
		setTrainInfoMode(false);
});
sidebar.on('closing', () => {
	if (humpPrepareMode)
		setHumpPrepareMode(false);
	if (humpPickMode !== null)
		setHumpPickMode(null);
	if (humpTrainPickMode)
		setHumpTrainPickMode(false);
	if (trainInfoMode)
		setTrainInfoMode(false);
});

function showRouteBanner(html, kind, timeoutMs) {
	clearTimeout(routeBannerTimeout);
	routeBanner.innerHTML = html;
	routeBanner.className = `routeBanner-${kind}`;
	routeBanner.style.display = 'block';
	if (timeoutMs > 0)
		routeBannerTimeout = setTimeout(hideRouteBanner, timeoutMs);
}

function hideRouteBanner() {
	clearTimeout(routeBannerTimeout);
	routeBanner.style.display = 'none';
}

// Virtual "held Shift": lets touch/mouse-only users select route endpoints
// without keeping the keyboard key pressed.
function updateRouteCursor() {
	map.getContainer().classList.toggle('routeShiftOn', routeShiftMode || routeShiftKeyDown || handbrakeMode || handbrakeKeyDown || trainInfoMode || humpPickMode !== null || humpExtraPickMode !== null || humpTrainPickMode || humpPrepareMode);
}

function setRouteShiftMode(enabled) {
	routeShiftMode = enabled;
	if (routeShiftTab !== null)
		routeShiftTab.classList.toggle('routeShiftActive', enabled);
	if (!enabled)
		hideTrackHoverTooltip();
	updateRouteCursor();
}

document.addEventListener('keydown', e => {
	if (e.key === 'Shift' && !routeShiftKeyDown) {
		routeShiftKeyDown = true;
		updateRouteCursor();
	} else if (e.key === 'Control' && !handbrakeKeyDown) {
		handbrakeKeyDown = true;
		updateRouteCursor();
	}
});

document.addEventListener('keyup', e => {
	if (e.key === 'Shift') {
		routeShiftKeyDown = false;
		hideTrackHoverTooltip();
		updateRouteCursor();
	} else if (e.key === 'Control') {
		handbrakeKeyDown = false;
		updateRouteCursor();
		hideCarSpeedTooltip();
	}
});

window.addEventListener('blur', () => {
	if (routeShiftKeyDown || handbrakeKeyDown) {
		routeShiftKeyDown = false;
		handbrakeKeyDown = false;
		hideTrackHoverTooltip();
		updateRouteCursor();
		hideCarSpeedTooltip();
	}
});

function toggleRouteShiftMode() {
	const enabled = !routeShiftMode;
	if (enabled && humpPrepareMode)
		setHumpPrepareMode(false);
	if (enabled && humpExtraPickMode !== null)
		setHumpExtraPickMode(null);
	if (enabled && humpTrainPickMode)
		setHumpTrainPickMode(false);
	if (enabled && humpPickMode !== null)
		setHumpPickMode(null);
	if (enabled && handbrakeMode)
		toggleHandbrakeMode();
	if (enabled && trainInfoMode)
		setTrainInfoMode(false);
	setRouteShiftMode(enabled);
	if (enabled) {
		showRouteBanner(
			TXT('Режим установки маршрутов "Shift" включён — выберите точку А и точку Б.', 'Route mode (Shift) is on — select point A and point B.') +
			TXT('<span class="routeBanner-hint">Escape — отмена</span>', '<span class="routeBanner-hint">Escape — cancel</span>'),
			'info', 0);
	} else {
		// Turning the mode off also removes any route highlight.
		clearRouteSelection();
	}
}

function toggleHandbrakeMode() {
	handbrakeMode = !handbrakeMode;
	if (handbrakeMode && humpPrepareMode)
		setHumpPrepareMode(false);
	if (handbrakeMode && humpExtraPickMode !== null)
		setHumpExtraPickMode(null);
	if (handbrakeMode && humpTrainPickMode)
		setHumpTrainPickMode(false);
	if (handbrakeMode && humpPickMode !== null)
		setHumpPickMode(null);
	if (handbrakeMode && routeShiftMode)
		setRouteShiftMode(false);
	if (handbrakeMode && trainInfoMode)
		setTrainInfoMode(false);
	if (handbrakeTab !== null)
		handbrakeTab.classList.toggle('handbrakeActive', handbrakeMode);
	updateRouteCursor();
	if (handbrakeMode) {
		showRouteBanner(
			TXT('Режим установки ручного тормоза (Ctrl) включён — нажмите на вагон, чтобы затянуть/отпустить ручной тормоз.', 'Handbrake mode (Ctrl) is on — click a car to apply/release its handbrake.') +
			TXT('<span class="routeBanner-hint">Escape — отмена</span>', '<span class="routeBanner-hint">Escape — cancel</span>'),
			'info', 0);
	} else {
		hideRouteBanner();
		hideCarSpeedTooltip();
	}
}

const carSpeedTooltip = document.getElementById('carSpeedTooltip');

function hideCarSpeedTooltip() {
	if (carSpeedTooltip !== null)
		carSpeedTooltip.style.display = 'none';
}

function updateCarSpeedTooltip(carId, e) {
	const originalEvent = e.originalEvent;
	if (!(handbrakeMode || handbrakeKeyDown || (originalEvent && originalEvent.ctrlKey))) {
		hideCarSpeedTooltip();
		return;
	}
	const carData = allCarData.get(carId);
	if (!carData) {
		hideCarSpeedTooltip();
		return;
	}
	const speed = typeof carData.speed === 'number' ? carData.speed : 0;
	const speedText = TXT(`${carId} · ${speed.toFixed(1)} км/ч`, `${carId} · ${speed.toFixed(1)} km/h`);
	const destinationTrack = destinationTrackForCar(carId);
	const destinationStation = carData.destinationYardId
		|| (destinationTrack ? destinationTrack.split('-')[0] : null);
	let destinationLine = '';
	if (destinationTrack) {
		const stationSuffix = destinationStation && !destinationTrack.startsWith(destinationStation + '-')
			? ` (${destinationStation})`
			: '';
		destinationLine = `<div class="carSpeedTooltip-destination">→ ${destinationTrack}${stationSuffix}</div>`;
	} else if (destinationStation) {
		destinationLine = `<div class="carSpeedTooltip-destination">→ ${destinationStation}</div>`;
	}
	carSpeedTooltip.innerHTML = `<div>${speedText}</div>${destinationLine}`;
	if (originalEvent) {
		carSpeedTooltip.style.left = `${originalEvent.clientX + 14}px`;
		carSpeedTooltip.style.top = `${originalEvent.clientY + 14}px`;
	}
	carSpeedTooltip.style.display = 'block';
}

const trackHoverTooltip = document.getElementById('trackHoverTooltip');
let trackHoverRaf = null;
let trackHoverEvent = null;

function hideTrackHoverTooltip() {
	if (trackHoverRaf !== null) {
		cancelAnimationFrame(trackHoverRaf);
		trackHoverRaf = null;
	}
	trackHoverEvent = null;
	if (trackHoverTooltip !== null)
		trackHoverTooltip.style.display = 'none';
}

function trackDisplayName(trackId) {
	const dash = trackId.indexOf('-');
	return dash >= 0 ? trackId.slice(dash + 1) : trackId;
}

function updateTrackHoverTooltip() {
	if (trackHoverEvent === null)
		return;
	const event = trackHoverEvent;
	const originalEvent = event.originalEvent;
	const trackId = findTrackAt(event.latlng);
	if (trackId === null) {
		if (trackHoverTooltip !== null)
			trackHoverTooltip.style.display = 'none';
		return;
	}
	if (trackHoverTooltip === null)
		return;
	trackHoverTooltip.textContent = trackDisplayName(trackId);
	if (originalEvent) {
		trackHoverTooltip.style.left = `${originalEvent.clientX + 14}px`;
		trackHoverTooltip.style.top = `${originalEvent.clientY + 14}px`;
	}
	trackHoverTooltip.style.display = 'block';
}

function queueTrackHover(event) {
	const originalEvent = event.originalEvent;
	const active = routeShiftMode || routeShiftKeyDown || (originalEvent && originalEvent.shiftKey);
	if (!active) {
		hideTrackHoverTooltip();
		return;
	}
	trackHoverEvent = event;
	if (trackHoverRaf !== null)
		return;
	trackHoverRaf = requestAnimationFrame(() => {
		trackHoverRaf = null;
		updateTrackHoverTooltip();
	});
}

map.on('mousemove', queueTrackHover);
map.on('mouseout', () => hideTrackHoverTooltip());

function toggleCarHandbrake(carId) {
	const carData = allCarData.get(carId);
	if (!carData || !carData.guid) {
		console.warn(`No GUID for car ${carId}`);
		return;
	}

	const url = new URL(`/car/${encodeURIComponent(carData.guid)}/handbrake`, location);
	url.searchParams.set('state', 'toggle');
	fetch(url, { method: 'POST' })
		.then(async response => {
			if (!response.ok)
				throw new Error(`HTTP ${response.status}`);
			const data = await response.json();
			showRouteBanner(
				TXT(`Ручной тормоз ${data.applied ? 'зажат' : 'отпущен'}: <b>${carId}</b>`, `Handbrake ${data.applied ? 'applied' : 'released'}: <b>${carId}</b>`),
				data.applied ? 'ok' : 'info', 3000);
		})
		.catch(error => {
			console.error(`Failed to toggle handbrake for ${carId}:`, error);
			showRouteBanner(TXT(`Не удалось переключить ручной тормоз <b>${carId}</b>: ${error.message}`, `Failed to toggle the handbrake of <b>${carId}</b>: ${error.message}`), 'error', 6000);
		});
}

function clearRouteFlash() {
	clearTimeout(routeHighlightTimeout);
	routeHighlightTimeout = null;
	routeHighlight.forEach(layer => map.removeLayer(layer));
	routeHighlight = [];
}

function clearRouteHighlights() {
	clearRouteFlash();
	if (routeStartHighlight !== null) {
		map.removeLayer(routeStartHighlight);
		routeStartHighlight = null;
	}
}

function applyRouteFlash(event) {
	if (!event || typeof event !== 'object' || !Array.isArray(event.path))
		return;
	const id = event.id !== undefined && event.id !== null ? String(event.id) : null;
	if (id !== null && id === routeFlashSeenId)
		return;
	routeFlashSeenId = id;
	clearRouteFlash();
	routeHighlight = event.path
		.map(trackId => highlightTrack(trackId, '#3ddc97', 4))
		.filter(layer => layer !== null);
	const duration = Number(event.remainingMs ?? event.durationMs ?? 3000);
	routeHighlightTimeout = setTimeout(clearRouteFlash, Number.isFinite(duration) ? Math.max(0, duration) : 3000);
}

function clearRouteSelection() {
	routeStartTrackId = null;
	clearRouteHighlights();
	hideRouteBanner();
}

function highlightTrack(trackId, color, weight) {
	const coords = trackCoordinates.get(trackId);
	if (!coords)
		return null;
	return L.polyline(coords, {
		color,
		weight,
		opacity: 0.9,
		interactive: false,
		renderer: canvasRenderer,
	}).addTo(map);
}

function pointSegmentDistanceSq(px, py, ax, ay, bx, by) {
	const dx = bx - ax;
	const dy = by - ay;
	const lengthSq = dx * dx + dy * dy;
	let t = lengthSq === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / lengthSq;
	t = Math.max(0, Math.min(1, t));
	const cx = ax + t * dx;
	const cy = ay + t * dy;
	const ex = px - cx;
	const ey = py - cy;
	return ex * ex + ey * ey;
}

function findTrackAt(latlng) {
	const degreesPerPixel = 360 / (256 * Math.pow(2, map.getZoom()));
	const maxDistance = Math.max(6 * degreesPerPixel, metersToDegrees * 2);
	let bestTrackId = null;
	let bestDistanceSq = maxDistance * maxDistance;

	// Junction branches are the short switch segments drawn as the solid and
	// dashed lines. They must not be selectable as route endpoints; clicking
	// the junction icon itself still toggles the switch.
	trackCoordinates.forEach((coords, trackId) => {
		if (junctionBranchTrackIds.has(trackId))
			return;

		for (let i = 0; i < coords.length - 1; i++) {
			const distanceSq = pointSegmentDistanceSq(
				latlng.lat, latlng.lng,
				coords[i].lat, coords[i].lng,
				coords[i + 1].lat, coords[i + 1].lng);
			if (distanceSq < bestDistanceSq) {
				bestDistanceSq = distanceSq;
				bestTrackId = trackId;
			}
		}
	});

	return bestTrackId;
}

function requestRoute(fromTrackId, toTrackId) {
	const url = new URL('/route', location);
	url.searchParams.set('from', fromTrackId);
	url.searchParams.set('to', toTrackId);
	return fetch(url, { method: 'POST' })
		.then(r => r.json().catch(() => null).then(data => ({ status: r.status, data })))
		.then(({ status, data }) => {
			if (status === 403)
				throw new Error('No permission to set routes');
			if (status === 404)
				return null;
			if (status === 409 && data && data.error) {
				const names = data.junctions && Array.isArray(data.junctions)
					? data.junctions.map(j => j.name || j.id).join(', ')
					: '';
				throw new Error(names ? `${data.error} ${names}` : data.error);
			}
			if (status < 200 || status >= 300)
				throw new Error(`Route request failed (${status})`);
			return data;
		});
}

async function setRoute(fromTrackId, toTrackId) {
	try {
		const route = await requestRoute(fromTrackId, toTrackId);
		routeStartTrackId = null;
		clearRouteHighlights();

		if (route === null) {
			showRouteBanner(`No route from <b>${fromTrackId}</b> to <b>${toTrackId}</b>`, 'error', 8000);
			return;
		}

		if (route.flash)
			applyRouteFlash(route.flash);
		else
			applyRouteFlash({ id: `local-${Date.now()}`, path: route.path, durationMs: 3000 });
		route.junctions.forEach(({ id, branch }) => {
			const current = junctionsById.get(id);
			updateJunctionOverlay(
				id,
				branch,
				current ? current.occupied : false,
				current ? current.occupiedBy : '',
				current ? current.reserved : reservedJunctionKeys.has(id));
		});

		const changed = route.junctions.filter(junction => junction.changed).length;
		showRouteBanner(
			`Route set: <b>${fromTrackId}</b> → <b>${toTrackId}</b> · ` +
			`${route.junctions.length} switches, ${changed} changed`,
			'ok', 15000);
	} catch (err) {
		routeStartTrackId = null;
		clearRouteHighlights();
		console.error(err);
		showRouteBanner(`Could not set route: ${err.message}`, 'error', 8000);
	}
}

function handleTrackSelection(trackId) {
	if (routeStartTrackId === null) {
		clearRouteHighlights();
		routeStartTrackId = trackId;
		routeStartHighlight = highlightTrack(trackId, '#ff9f1c', 5);
		showRouteBanner(
			`Route from <b>${trackId}</b> — Shift+click the destination track` +
			`<span class="routeBanner-hint">Esc to cancel</span>`,
			'info', 0);
		return;
	}

	if (trackId === routeStartTrackId) {
		clearRouteSelection();
		return;
	}

	setRoute(routeStartTrackId, trackId);
}

map.on('click', e => {
	if (humpExtraPickMode !== null) {
		const extraTrackId = findTrackAt(e.latlng);
		if (extraTrackId !== null)
			handleHumpExtraTrackPick(extraTrackId);
		return;
	}

	if (humpPickMode !== null) {
		const humpTrackId = findTrackAt(e.latlng);
		if (humpTrackId !== null)
			handleHumpTrackPick(humpTrackId);
		return;
	}

	// Route selection is Shift+click (or the sidebar "Shift mode" button) so
	// that ordinary map clicks stay untouched.
	if (!e.originalEvent.shiftKey && !routeShiftMode)
		return;
	const trackId = findTrackAt(e.latlng);
	if (trackId !== null)
		handleTrackSelection(trackId);
});

document.addEventListener('keydown', e => {
	if (e.key !== 'Escape')
		return;
	if (drawingTool !== null) {
		setDrawingTool(null);
		return;
	}
	if (humpPrepareMode)
		setHumpPrepareMode(false);
	if (humpTrainPickMode)
		setHumpTrainPickMode(false);
	if (humpExtraPickMode !== null)
		setHumpExtraPickMode(null);
	if (humpPickMode !== null)
		setHumpPickMode(null);
	if (handbrakeMode)
		toggleHandbrakeMode();
	if (trainInfoMode)
		setTrainInfoMode(false);
	if (routeShiftMode)
		setRouteShiftMode(false);
	clearRouteSelection();
});

/////////////////////
// signals

const signalMarkers = new Map();

function signalAspectLabel(aspectId) {
	const key = (aspectId || '').toUpperCase();
	const labels = {
		STOP: TXT('Стой', 'Stop'),
		CAUTION: TXT('Осторожно', 'Caution'),
		CAUTION_FLASHING: TXT('Осторожно (мигает)', 'Caution (flashing)'),
		DIVERGING_CAUTION: TXT('Отклонение: осторожно', 'Diverging caution'),
		DIVERGING_OPEN: TXT('Отклонение: открыт', 'Diverging clear'),
		OPEN: TXT('Открыт', 'Clear'),
		SHUNTING_OPEN: TXT('Маневровый открыт', 'Shunting open'),
		INVITATION: TXT('Пригласительный', 'Invitation'),
		DARK: TXT('Тёмный', 'Dark'),
		S1: TXT('Стой', 'Stop'),
		S1c: TXT('Стой (переезд)', 'Stop, crossing'),
		S2: TXT('Открыт', 'Clear'),
		S4: TXT('Ожидание осторожности', 'Expect caution'),
		S6: TXT('Осторожно', 'Caution'),
		DS1: TXT('Зелёный', 'Distant clear'),
		DS2: TXT('Зелёный мигающий', 'Distant clear flashing'),
		DS3: TXT('Жёлтый мигающий', 'Distant caution'),
		DS4: TXT('Жёлтый', 'Distant stop')
	};
	return labels[key] || aspectId;
}

function escapeSignalHtml(value) {
	return String(value ?? '').replace(/[&<>"']/g, ch => ({
		'&': '&amp;',
		'<': '&lt;',
		'>': '&gt;',
		'"': '&quot;',
		"'": '&#39;'
	})[ch]);
}

function getRuSignalSvg(aspect, mode, type) {
	const key = (aspect || '').toUpperCase();
	const tokenMap = {
		STOP: ['red'],
		CAUTION: ['yellow'],
		CAUTION_FLASHING: ['yellowBlink'],
		DIVERGING_CAUTION: ['yellow', 'lowerYellow'],
		DIVERGING_OPEN: ['green', 'lowerYellow'],
		OPEN: ['green'],
		SHUNTING_OPEN: ['white'],
		INVITATION: ['white', 'yellow']
	};
	const tokens = tokenMap[key];
	if (!tokens)
		return null;

	const isDistant = type === 'Distant';
	const manual = (mode || '').toLowerCase() === 'manual';
	const tokensSet = new Set(tokens);
	const height = isDistant ? 32 : 80;
	const slots = isDistant
		? [
			{ token: 'yellow', cy: 9, color: '#facc15' },
			{ token: 'green', cy: 23, color: '#22c55e' }
		]
		: [
			{ token: 'red', cy: 9, color: '#ef4444' },
			{ token: 'yellow', cy: 24, color: '#facc15' },
			{ token: 'green', cy: 40, color: '#22c55e' },
			{ token: 'lowerYellow', cy: 56, color: '#facc15' },
			{ token: 'white', cy: 70, color: '#f8fafc' }
		];

	let distantTone = null;
	if (isDistant) {
		if (tokensSet.has('green'))
			distantTone = 'green';
		else if (tokensSet.has('red'))
			distantTone = 'yellow';
		else if (tokensSet.has('white'))
			distantTone = 'yellow';
		else
			distantTone = 'yellow';
	}

	let circles = '';
	for (const slot of slots) {
		const blink = !isDistant && slot.token === 'yellow' && tokensSet.has('yellowBlink');
		const lit = isDistant
			? slot.token === distantTone
			: tokensSet.has(slot.token) || blink;
		const fill = lit ? slot.color : '#2b313b';
		const animation = blink && lit
			? '<animate attributeName="opacity" values="1;0.15;1" dur="1s" repeatCount="indefinite"/>'
			: '';
		const radius = isDistant ? 4 : 5;
		circles += `<circle cx="8" cy="${slot.cy}" r="${radius}" fill="${fill}" stroke="#111827" stroke-width="1">${animation}</circle>`;
	}

	const border = manual ? '#f8fafc' : '#64748b';
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="${height}" viewBox="0 0 16 ${height}">`
		+ `<rect x="0.5" y="0.5" width="15" height="${height - 1}" rx="3" fill="#111827" stroke="${border}" stroke-width="1"/>`
		+ circles
		+ '</svg>';
	return 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(svg);
}


function makeSafeSignalId(id) {
	if (!id) return '';
	// Replace characters that have special meaning in CSS:
	// . (class), : (pseudo-class/attribute), [ (attribute selector),
	// # (ID), $ (data attribute), { } (content), ( ) (expression),
	// * (universal), + (adjacent sibling), > (child), space (descendant), % (percent)
	return id.replace(/[\.\:\[\]\#\$%\{\}\(\)\*\+\>\s]+/g, '_');
}

function getSignalIconUrl(aspect, mode, type) {
	if (loggingEnabled)
		console.log(`Getting signal icon for aspect ${aspect} and mode ${mode}, of type ${type}`);
	if (!aspect || aspect === 'OFF' || aspect.toUpperCase() === 'DARK') {
		if (type == "Distant") return 'res/signals.distant_off.webp';
		return 'res/signals.off.webp';
	}

	if (type === "Distant") {
		// Distant signals do not have a manual image
		if (loggingEnabled)
			console.log("Signal is of type 'distant'");
		mode = "automatic";
	}
	const ruIcon = getRuSignalSvg(aspect, mode, type);
	if (ruIcon)
		return ruIcon;
	const imageName = `${aspect.toLowerCase()}_${mode.toLowerCase()}`;

	// Match all known aspects by lowercasing the input
	const imageNames = [
		's1_manual', 's1c_manual', 's2_manual', 's4_manual', 's6_manual',
		's1_automatic', 's1c_automatic', 's2_automatic', 's4_automatic', 's6_automatic',
		'ds1_automatic', 'ds2_automatic', 'ds3_automatic', 'ds4_automatic'
	].map(x => x.toLowerCase());

	if (!imageNames.includes(imageName)) {
		console.log(`No valid image found for a signal with aspect ${aspect} and mode ${mode} of type ${type}. imageName var was ${imageName}`);
		return 'res/signals.all.webp';
	}

	return `res/signals.${imageName}.webp`;
}

const signalIconBaseSize = { normal: [10, 46], distant: [9, 20] };
const signalIconMaxScale = 3; // cap: icons won't grow beyond 3× their base size

function getSignalIconSize(type) {
	const base = type === "Distant" ? signalIconBaseSize.distant : signalIconBaseSize.normal;
	const zoom = map.getZoom();
	const scale = zoom < initialZoom - 4 ? 1 / (2 ** (initialZoom - 4 - zoom)) : 1;
	const minScale = 1 / signalIconMaxScale; // floor so they don't vanish entirely
	const s = Math.max(scale, minScale);
	return [Math.round(base[0] * s), Math.round(base[1] * s)];
}

function getSignalIcon(aspect, mode, type, rotation = 0) {
	const url = getSignalIconUrl(aspect, mode, type);
	const iconSize = getSignalIconSize(type);
	const [width, height] = iconSize;
	const angle = Number.isFinite(rotation) ? rotation : 0;
	const html = `<img src="${url}" alt="" draggable="false" style="width:${width}px;height:${height}px;display:block;transform:rotate(${angle}deg);transform-origin:50% 50%;pointer-events:none;">`;
	return L.divIcon({
		className: 'gorkaSignalIcon',
		html: html,
		iconSize: iconSize,
		iconAnchor: [width / 2, height / 2],
	});
}

function createSignalEntry(signalId, signalData) {
	const aspect = signalData.CurrentAspectId || 'OFF';
	const mode = signalData.Mode || 'Automatic';
	const signalType = signalData.Type;
	const position = Array.isArray(signalData.Position)
		? L.latLng(signalData.Position[0], signalData.Position[1])
		: L.latLng(0, 0);
	const name = signalData.Name || signalId;
	const yard = signalData.Yard || null;
	const aspects = Array.isArray(signalData.Aspects) ? signalData.Aspects.slice() : [];
	const rotation = Number.isFinite(signalData.Rotation) ? signalData.Rotation : 0;

	const entry = {
		marker: null,
		inMap: false,
		position,
		aspect,
		mode,
		type: signalType,
		name,
		yard,
		aspects,
		rotation
	};
	signalMarkers.set(signalId, entry);
	return entry;
}

function ensureSignalMarker(signalId, entry) {
	if (entry.marker)
		return entry.marker;
	const marker = L.marker(entry.position, {
		icon: getSignalIcon(entry.aspect, entry.mode, entry.type, entry.rotation),
		interactive: true,
		title: entry.name || signalId,
		zIndexOffset: Math.floor(entry.position.lat * 100000 + entry.position.lng * 100000),
	})
		.bindPopup(() => buildSignalPopup(signalId, entry.type), { maxWidth: 280 });
	entry.marker = marker;
	return marker;
}

function isSignalFilterVisible(signalId, entry) {
	const resolvedYard = entry.yard || yardFromSignalId(signalId);
	const yardVisible = resolvedYard ? (signalVisibility.yards[resolvedYard] ?? true) : true;
	const distantVisible = entry.type === 'Distant' ? signalVisibility.distant : true;
	return signalVisibility.show
		&& signalVisibility.all
		&& yardVisible
		&& distantVisible;
}

// Only signals inside the current viewport are added as DOM markers. With
// ~1900 signals, rendering all markers at once made map zooming freeze for
// hundreds of milliseconds; off-screen markers are created lazily on pan/zoom.
function syncSignalMarkers() {
	if (typeof map === 'undefined' || !map)
		return;
	const bounds = map.getBounds().pad(0.08);
	signalMarkers.forEach((entry, signalId) => {
		const shouldShow = isSignalFilterVisible(signalId, entry)
			&& bounds.contains(entry.position);
		if (shouldShow) {
			const marker = ensureSignalMarker(signalId, entry);
			if (!entry.inMap) {
				marker.addTo(map);
				entry.inMap = true;
			}
		} else if (entry.inMap && entry.marker) {
			if (entry.marker.isPopupOpen())
				entry.marker.closePopup();
			entry.marker.remove();
			entry.inMap = false;
		}
	});
}

function buildSignalPopup(signalId, signalType) {
	if (loggingEnabled) {
		console.log("buildSignalPopup called");
		console.log(`Signal ID   : ${signalId}`);
		console.log(`Signal type : ${signalType}`);
	}

	const state = signalMarkers.get(signalId);
	if (!state)
		return '';

	const displayName = state.name || signalId;
	if (signalType == "Distant") {
		const el = document.createElement('strong');
		el.style.fontSize = '1.1em';
		el.textContent = displayName;
		return el;
	}

	// If mode is not known, assume manual
	const isManual = state.mode === 'Manual';
	// Get valid aspects from the signal itself (DVSignals/RuSignals pack aware).
	const validAspects = (state.aspects && state.aspects.length)
		? state.aspects
		: ['S2', 'S4', 'S6', 'S1', 'S1c'];
	const aspectOptions = validAspects.map(aspect => {
		const safeAspect = escapeSignalHtml(aspect);
		return `<option value="${safeAspect}" ${aspect === state.aspect ? 'selected' : ''}>${escapeSignalHtml(signalAspectLabel(aspect))}</option>`;
	}).join('');
	const metaParts = [];
	if (state.yard)
		metaParts.push(state.yard);
	if (displayName !== signalId)
		metaParts.push(signalId);
	const idLine = metaParts.length
		? `<div style="font-size:0.8em;color:#888">${escapeSignalHtml(metaParts.join(' · '))}</div>`
		: '';

	const container = document.createElement('div');
	container.style.cssText = 'min-width:200px;font-family:sans-serif';
	container.innerHTML = `
		<strong style="font-size:1.1em">${escapeSignalHtml(displayName)}</strong>
			${idLine}
			<div style="margin:6px 0">
				Mode: <strong id="sig-mode-label-${makeSafeSignalId(signalId)}">${escapeSignalHtml(state.mode)}</strong>
			</div>
			<label style="display:flex;align-items:center;gap:6px;margin-bottom:10px;cursor:pointer">
				<input type="checkbox" id="sig-manual-${makeSafeSignalId(signalId)}" ${isManual ? 'checked' : ''}>
				Manual control
			</label>
			<div id="sig-aspect-row-${makeSafeSignalId(signalId)}" style="display:${isManual ? 'block' : 'none'}">
				<div style="margin-bottom:4px">Set aspect:</div>
				<select id="sig-aspect-select-${makeSafeSignalId(signalId)}" style="width:100%;margin-bottom:8px;max-height:120px;overflow-y:auto">
					${aspectOptions}
				</select>
				<button id="sig-apply-${makeSafeSignalId(signalId)}"
					style="width:100%;padding:4px;background:#2a6;color:#fff;border:none;border-radius:3px;cursor:pointer">
					Apply aspect
				</button>
			</div>
			<div id="sig-status-${makeSafeSignalId(signalId)}" style="margin-top:6px;font-size:0.85em;color:gray"></div>
		`;

	const manualCheckbox = container.querySelector(`#sig-manual-${makeSafeSignalId(signalId)}`);
	if (manualCheckbox) {
		manualCheckbox.addEventListener('change', e => {
			const newMode = e.target.checked ? 'Manual' : 'Automatic';
			if (newMode === state.mode) return; // already in this mode, skip
			postSignalControl(signalId, { mode: newMode })
				.then(result => {
					if (result.ok) {
						const entry = signalMarkers.get(signalId);
						if (entry) {
							entry.mode = newMode;
							if (entry.marker)
								entry.marker.setIcon(getSignalIcon(entry.aspect, entry.mode, signalType, entry.rotation));
						}
						const modeLabel = container.querySelector(`#sig-mode-label-${makeSafeSignalId(signalId)}`);
						if (modeLabel) modeLabel.textContent = newMode;
						const aspectRow = container.querySelector(`#sig-aspect-row-${makeSafeSignalId(signalId)}`);
						if (aspectRow) aspectRow.style.display = e.target.checked ? 'block' : 'none';
						setSignalStatus(signalId, container, `Mode set to ${newMode}.`);
					} else {
						const message = result.status === 403
							? TXT('Нет прав на управление сигналами.', 'No permission to control signals.')
							: 'Failed to set mode.';
						setSignalStatus(signalId, container, message, true);
						e.target.checked = !e.target.checked; // revert on failure
					}
				});
		});
	}

	const applyButton = container.querySelector(`#sig-apply-${makeSafeSignalId(signalId)}`);
	if (applyButton) {
		applyButton.addEventListener('click', () => {
			const aspectSelect = container.querySelector(`#sig-aspect-select-${makeSafeSignalId(signalId)}`);
			if (!aspectSelect) return;
			const aspect = aspectSelect.value;
			postSignalControl(signalId, { aspect })
				.then(result => {
					const ok = result.ok;
					const message = ok
						? `Aspect set to ${aspect}.`
						: (result.status === 403
							? TXT('Нет прав на управление сигналами.', 'No permission to control signals.')
							: 'Failed to set aspect.');
					setSignalStatus(signalId, container, message, !ok);
					if (ok) {
						const entry = signalMarkers.get(signalId);
						if (entry) {
							entry.aspect = aspect;
							if (entry.marker)
								entry.marker.setIcon(getSignalIcon(entry.aspect, entry.mode, signalType, entry.rotation));
						}
					}
				});
		});
	}

	return container;
}

function setSignalStatus(signalId, container, msg, isError = false) {
	const statusEl = container.querySelector(`#sig-status-${makeSafeSignalId(signalId)}`);
	if (statusEl) {
		statusEl.textContent = msg;
		statusEl.style.color = isError ? '#c44' : 'gray';
	}
}

function postSignalControl(signalId, params) {
	return fetch(new URL(`/signal/control`, location), {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ signalId, ...params })
	})
		.then(r => {
			if (r.ok || r.status === 204) return { ok: true, status: r.status };

			if (r.status === 403) console.warn('No permission to control signal #' + signalId);
			else if (r.status === 404) console.warn('Signal not found: #' + signalId);
			else if (r.status === 400) console.warn('Bad request when controlling signal ' + signalId);
			else if (r.status === 401) console.warn('Unauthorized to control signal ' + signalId);
			else if (r.status >= 500) console.warn('Server error (' + r.status + ') when controlling signal ' + signalId);

			return { ok: false, status: r.status };
		})
		.catch(err => {
			console.error(`Failed to control signal #${signalId}:`, err);
			return { ok: false, status: 0 };
		});
}

function updateAllSignals(signalsData) {
	let addedSignals = false;
	let visibilityChanged = false;
	Object.entries(signalsData).forEach(([signalId, signalData]) => {
		if (loggingEnabled)
			console.log(`Updating signal ${signalId} with aspect ${signalData.CurrentAspectId} and mode ${signalData.Mode}`);
		let existing = signalMarkers.get(signalId);
		if (!existing) {
			if (!signalData.Position)
				return;
			existing = createSignalEntry(signalId, signalData);
			addedSignals = true;
			return;
		}

		if (signalData.Name && existing.name !== signalData.Name) {
			existing.name = signalData.Name;
			if (existing.marker && existing.marker.getElement())
				existing.marker.getElement().title = existing.name;
		}
		if (signalData.Yard && existing.yard !== signalData.Yard) {
			existing.yard = signalData.Yard;
			visibilityChanged = true;
		}
		if (Array.isArray(signalData.Aspects) && signalData.Aspects.length)
			existing.aspects = signalData.Aspects.slice();

		const aspect = signalData.CurrentAspectId || 'OFF';
		const mode = signalData.Mode ?? existing.mode;
		const signalType = signalData.Type || existing.type;
		const rotation = Number.isFinite(signalData.Rotation) ? signalData.Rotation : (existing.rotation ?? 0);

		const aspectChanged = existing.aspect !== aspect;
		const modeChanged = existing.mode !== mode;
		const typeChanged = existing.type !== signalType;
		const rotationChanged = Math.abs((existing.rotation ?? 0) - rotation) > 0.1;

		// Update state first so setIcon uses the correct aspect+mode combination
		if (aspectChanged) existing.aspect = aspect;
		if (modeChanged) existing.mode = mode;
		if (typeChanged) {
			existing.type = signalType;
			visibilityChanged = true;
		}
		if (rotationChanged) existing.rotation = rotation;

		// Regenerate icon whenever aspect, mode, type or rotation changes
		if ((aspectChanged || modeChanged || typeChanged || rotationChanged) && existing.marker) {
			existing.marker.setIcon(getSignalIcon(existing.aspect, existing.mode, existing.type, existing.rotation));
		}

		// If the popup is currently open, patch the DOM directly so it stays live
		if ((aspectChanged || modeChanged) && existing.marker && existing.marker.isPopupOpen()) {
			const modeLabel = document.getElementById(`sig-mode-label-${makeSafeSignalId(signalId)}`);
			const manualCb = document.getElementById(`sig-manual-${makeSafeSignalId(signalId)}`);
			const aspectSel = document.getElementById(`sig-aspect-select-${makeSafeSignalId(signalId)}`);
			const aspectRow = document.getElementById(`sig-aspect-row-${makeSafeSignalId(signalId)}`);

			if (modeLabel) modeLabel.textContent = mode;
			if (manualCb) manualCb.checked = mode === 'Manual';
			if (aspectRow) aspectRow.style.display = mode === 'Manual' ? 'block' : 'none';
			if (aspectSel) aspectSel.value = aspect;
		}
	});
	if ((addedSignals || visibilityChanged) && typeof syncSignalMarkers === 'function')
		syncSignalMarkers();
}

/////////////////////
// following

function setSelectedCar(carId) {
	if (selectedCarId === carId)
		return;
	const previous = selectedCarId;
	selectedCarId = carId;
	if (previous !== null && carMarkers.has(previous))
		updateCarMarker(previous);
	if (carId !== null && carMarkers.has(carId))
		updateCarMarker(carId);
}

function selectCar(carId, shouldScroll) {
	setSelectedCar(carId);

	for (const row of carListBody.querySelectorAll('.following'))
		row.classList.remove('following');
	const carListRow = document.getElementById(`carList-${carId}`)
	carListRow.classList.add('following');
	if (shouldScroll)
		carListRow.scrollIntoView({ block: 'center' });

	for (const elem of jobListBody.querySelectorAll('.following'))
		elem.classList.remove('following');
	const jobListElems = jobListBody.querySelectorAll(`.jobList-carCell-${carId}`);
	for (const elem of jobListElems) {
		elem.classList.add('following');
		elem.closest('tbody').classList.add('following');
	}
	if (shouldScroll && jobListElems.length > 0)
		jobListElems[0].scrollIntoView({ block: 'center' });
}

function followCar(carId, shouldScroll) {
	lastCarClick = { carId: null, time: 0 };
	selectCar(carId, shouldScroll);
	setMarkerToFollow(carMarkers.get(carId));
}

/////////////////////
// player

const playerMarkers = new Map();
let playerScalingEnabled = true;

function getPlayerOverlayBounds(position) {
	const playerScaleFactor = playerScalingEnabled ? scaleMarkerFactor : 1;
	const size = metersToDegrees * 2 * playerScaleFactor;
	return [[position[0] - size, position[1] - size], [position[0] + size, position[1] + size]];
}

function updatePlayerOverlays(data) {
	const existingPlayerIds = Array.from(playerMarkers.keys());
	// Remove markers from disconnected players
	existingPlayerIds
		.filter(id => !data.hasOwnProperty(id))
		.forEach(id => {
			removePlayerOverlay(id);
		});
	// Add markers for new players
	Object.entries(data)
		.filter(([id]) => !existingPlayerIds.includes(id))
		.forEach(([id, playerData]) => {
			createPlayerMarker(id, playerData);
		});
	Object.entries(data).forEach(([id, playerData]) => {
		const polygonElem = document.getElementById(`playerPolygon-${id}`);
		polygonElem.setAttribute('transform', `rotate(${playerData.rotation})`);
		const marker = playerMarkers.get(id);
		marker.position = playerData.position;
		marker.overlay.setBounds(getPlayerOverlayBounds(playerData.position));
		marker.playerLabel.setLatLng(playerData.position);
	});
}

function removePlayerOverlay(id) {
	document.getElementById(`playerPolygon-${id}`)?.remove();
	const marker = playerMarkers.get(id);
	if (marker) {
		// cleanup
		marker.overlay.remove();
		marker.playerLabel.remove();
	}
	playerMarkers.delete(id);
}

function createPlayerOverlay(id, playerData) {
	const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
	svg.setAttribute('viewBox', '-15 -15 30 30');
	const polygon = document.createElementNS(svg.namespaceURI, 'polygon');
	polygon.setAttribute('id', `playerPolygon-${id}`);
	polygon.setAttribute('fill', playerData.color);
	polygon.setAttribute('fill-opacity', '70%');
	polygon.setAttribute('stroke', 'black');
	polygon.setAttribute('stroke-width', '1%');
	polygon.setAttribute('points', '0,-10 10,10 0,5 -10,10');
	svg.appendChild(polygon);
	return svg;
}

function createPlayerMarker(id, playerData) {
	const overlay = L.svgOverlay(
		createPlayerOverlay(id, playerData),
		getPlayerOverlayBounds(playerData.position),
		{ interactive: true, bubblingMouseEvents: false }
	)
		.addEventListener('click', e => setMarkerToFollow(e.target))
		.addTo(map);

	// If a tooltip is used, it cannot be bound properly to the overlay as the overlay doesnt have a latlng, so create a separate marker just for the tooltip
	const playerLabel = L.marker(playerData.position, {
		icon: L.divIcon({
			html: `<div style="background: rgba(0,0,0,0.7); color: white; padding: 2px 6px; border-radius: 3px; font-weight: bold; white-space: nowrap; opacity: 0.7;">${id}</div>`,
			iconSize: null, // let size scale with content
			iconAnchor: [0, -20]
		})
	})
		.addEventListener('click', () => setMarkerToFollow(overlay))
		.addTo(map);

	playerMarkers.set(id, { overlay, playerLabel, position: playerData.position });
}

function scrollToTrack(trackId) {
	stopFollowing();
	const polyLine = trackPolyLines.get(trackId);
	if (polyLine)
		map.panTo(polyLine.getCenter());
}

fetch(new URL('/player', location))
	.then(resp => resp.json())
	.then(data => {
		updatePlayerOverlays(data);
		zoomToAllPlayers();
	}
	);

/////////////////////
// loco control

const locoIdSelect = document.getElementById('locoControlLocoId');
const locoControlEmpty = document.getElementById('locoControlEmpty');
const locoControlContent = document.getElementById('locoControlContent');
const locoBrakePipeDisplay = document.getElementById('locoControlBrakePipe');
const locoBrakePipeBar = document.getElementById('locoBrakePipeBar');
const locoSpeedDisplay = document.getElementById('locoControlForwardSpeed');
const locoTrainBrakeInput = document.getElementById('locoControlTrainBrakeInput');
const locoIndependentBrakeInput = document.getElementById('locoControlIndependentBrakeInput');
const locoReverserReverseButton = document.getElementById('locoControlReverserReverseButton');
const locoReverserNeutralButton = document.getElementById('locoControlReverserNeutralButton');
const locoReverserForwardButton = document.getElementById('locoControlReverserForwardButton');
const locoThrottleInput = document.getElementById('locoControlThrottleInput');
const locoControlCoupleButton = document.getElementById('locoControlCoupleButton');
const locoControlUncoupleButton = document.getElementById('locoControlUncoupleButton');
const locoControlUncoupleSelect = document.getElementById('locoControlUncoupleSelect');
const locoControlWindow = document.getElementById('locoControlWindow');
const locoWindowCloseButton = document.getElementById('locoWindowCloseButton');
const locoControlEngineButton = document.getElementById('locoControlEngineButton');
const locoControlReverserChip = document.getElementById('locoControlReverserChip');
const locoControlThrottleChip = document.getElementById('locoControlThrottleChip');
const locoControlSlipChip = document.getElementById('locoControlSlipChip');
const locoControlHandbrakeChip = document.getElementById('locoControlHandbrakeChip');
const locoControlThrottleValue = document.getElementById('locoControlThrottleValue');
const locoControlIndependentBrakeValue = document.getElementById('locoControlIndependentBrakeValue');
const locoControlTrainBrakeValue = document.getElementById('locoControlTrainBrakeValue');
let locoListSignature = null;

function updateLocoList() {
	const locoIds = Array.from(allCarData.entries())
		.filter(([_, carData]) => carData.canBeControlled)
		.map(([id, _]) => id.slice(2))
		.sort();
	const signature = locoIds.join('|');
	if (signature === locoListSignature)
		return;
	locoListSignature = signature;
	const previous = locoIdSelect.value;
	locoIdSelect.replaceChildren(...locoIds.map(id => {
		const option = document.createElement('option');
		option.value = id;
		option.textContent = id;
		return option;
	}));
	if (previous && locoIds.includes(previous))
		locoIdSelect.value = previous;
	else if (locoIds.length > 0)
		locoIdSelect.value = locoIds[0];
	updateLocoDisplay();
}

function updateReverserButtons(reverser) {
	const value = Number(reverser) || 0;
	locoReverserReverseButton.classList.toggle('locoReverserActive', value < 0.25);
	locoReverserNeutralButton.classList.toggle('locoReverserActive', value >= 0.25 && value <= 0.75);
	locoReverserForwardButton.classList.toggle('locoReverserActive', value > 0.75);
}

let locoUncoupleSignature = '';

function updateCouplingControls(carData) {
	const canCouple = carData.canCouple === true;
	const carsInFront = Number(carData.carsInFront) || 0;
	const carsInRear = Number(carData.carsInRear) || 0;

	locoControlCoupleButton.disabled = !canCouple;
	locoControlUncoupleButton.disabled = carsInFront === 0 && carsInRear === 0;

	const signature = `${carsInFront}:${carsInRear}`;
	if (signature === locoUncoupleSignature)
		return;
	locoUncoupleSignature = signature;

	const options = [];
	for (let i = carsInFront; i >= 1; i--)
		options.push(i);
	for (let i = 1; i <= carsInRear; i++)
		options.push(-i);
	locoControlUncoupleSelect.replaceChildren(...options.map(i => {
		const option = document.createElement('option');
		option.setAttribute('value', i);
		option.textContent = i >= 0 ? `\u002b${i}` : `\u2212${-i}`;
		return option;
	}));
}

function getControlledLocoGuid() {
	return allCarData.get(`L-${locoIdSelect.value}`)?.guid;
}

let locoTrainBrakeEditing = false;
let locoIndependentBrakeEditing = false;
let locoThrottleEditing = false;

function setSliderDisplay(input, output, value, editing) {
	if (editing)
		return;
	const percent = Math.max(0, Math.min(100, Math.round((Number(value) || 0) * 100)));
	input.value = String(percent);
	if (output)
		output.textContent = `${percent}%`;
}

function updateLocoTrainBrakeInput(carData) {
	setSliderDisplay(locoTrainBrakeInput, locoControlTrainBrakeValue, carData.trainBrake, locoTrainBrakeEditing);
}

function updateLocoIndependentBrakeInput(carData) {
	setSliderDisplay(locoIndependentBrakeInput, locoControlIndependentBrakeValue, carData.independentBrake, locoIndependentBrakeEditing);
}

function updateLocoThrottleInput(carData) {
	setSliderDisplay(locoThrottleInput, locoControlThrottleValue, carData.throttle, locoThrottleEditing);
}

function setLocoPanelAvailable(available) {
	locoControlEmpty.style.display = available ? 'none' : 'block';
	locoControlContent.style.display = available ? 'flex' : 'none';
}

let locoEnginePending = false;
let locoEnginePendingTarget = null;
let locoEnginePendingTimer = null;

function updateLocoEngineButton(carData) {
	if (!locoControlEngineButton)
		return;
	const engineOn = carData.engineOn === true;
	if (locoEnginePending && locoEnginePendingTarget !== null && engineOn === locoEnginePendingTarget) {
		locoEnginePending = false;
		locoEnginePendingTarget = null;
		clearTimeout(locoEnginePendingTimer);
		locoEnginePendingTimer = null;
		updateLocoDisplay();
		return;
	}
	locoControlEngineButton.disabled = locoEnginePending;
	locoControlEngineButton.textContent = locoEnginePending
		? (locoEnginePendingTarget ? TXT('Запуск…', 'Starting…') : TXT('Остановка…', 'Stopping…'))
		: engineOn ? TXT('Заглушить', 'Stop engine') : TXT('Запустить', 'Start engine');
	locoControlEngineButton.classList.toggle('locoEngineRunning', engineOn);
	locoControlEngineButton.title = engineOn
		? TXT('Двигатель работает', 'Engine is running')
		: TXT('Двигатель заглушен', 'Engine is stopped');
}

function updateLocoDisplay() {
	const locoId = locoIdSelect.value;
	const carData = locoId ? allCarData.get(`L-${locoId}`) : null;
	if (!carData || !carData.canBeControlled) {
		setLocoPanelAvailable(false);
		return;
	}
	setLocoPanelAvailable(true);

	const speed = Math.abs(Number(carData.forwardSpeed) || 0);
	const brakePipe = Number(carData.brakePipe) || 0;
	locoSpeedDisplay.textContent = speed.toFixed(0);
	locoBrakePipeDisplay.textContent = brakePipe.toFixed(1);
	if (locoBrakePipeBar)
		locoBrakePipeBar.style.height = `${Math.min(100, Math.max(0, brakePipe / 6 * 100))}%`;

	updateLocoTrainBrakeInput(carData);
	updateLocoIndependentBrakeInput(carData);
	updateLocoThrottleInput(carData);
	updateReverserButtons(carData.reverser);
	updateCouplingControls(carData);
	updateLocoEngineButton(carData);

	const reverser = Number(carData.reverser) || 0;
	locoControlReverserChip.textContent = reverser < 0.25
		? TXT('Назад', 'Reverse')
		: reverser > 0.75 ? TXT('Вперёд', 'Forward') : TXT('Нейтраль', 'Neutral');
	const throttlePercent = Math.round((Number(carData.throttle) || 0) * 100);
	locoControlThrottleChip.textContent = TXT(`Тяга ${throttlePercent}%`, `Throttle ${throttlePercent}%`);
	locoControlSlipChip.classList.toggle('visible', carData.isSlipping === true);
	locoControlHandbrakeChip.classList.toggle('visible', carData.handbrake === true);
}

let locoControlRefreshIntervalId = null;
let locoWindowVisible = false;

function makeFloatingWindowDraggable(windowElement, handleElement, storageKey) {
	if (!windowElement || !handleElement)
		return;
	const clampPosition = (left, top) => {
		const width = windowElement.offsetWidth || 300;
		const height = windowElement.offsetHeight || 200;
		return {
			left: Math.max(-width + 80, Math.min(window.innerWidth - 80, left)),
			top: Math.max(0, Math.min(window.innerHeight - 32, top)),
		};
	};
	try {
		const saved = JSON.parse(localStorage.getItem(storageKey) || 'null');
		if (saved && Number.isFinite(saved.left) && Number.isFinite(saved.top)) {
			const pos = clampPosition(saved.left, saved.top);
			windowElement.style.left = `${pos.left}px`;
			windowElement.style.top = `${pos.top}px`;
		}
	} catch (error) {
		console.warn('Failed to load window position', error);
	}
	let drag = null;
	const endDrag = event => {
		if (!drag || (event && event.pointerId !== drag.pointerId))
			return;
		drag = null;
		windowElement.classList.remove('windowDragging');
		const rect = windowElement.getBoundingClientRect();
		try {
			localStorage.setItem(storageKey, JSON.stringify({ left: Math.round(rect.left), top: Math.round(rect.top) }));
		} catch (error) {
			console.warn('Failed to save window position', error);
		}
	};
	handleElement.addEventListener('pointerdown', event => {
		if (event.pointerType === 'mouse' && event.button !== 0)
			return;
		if (event.target && event.target.closest && event.target.closest('button, input, select, a'))
			return;
		const rect = windowElement.getBoundingClientRect();
		drag = { pointerId: event.pointerId, dx: event.clientX - rect.left, dy: event.clientY - rect.top };
		windowElement.classList.add('windowDragging');
		try {
			if (handleElement.setPointerCapture)
				handleElement.setPointerCapture(event.pointerId);
		} catch (error) {
			// Synthetic/unsupported pointer events cannot be captured.
		}
		event.preventDefault();
	});
	handleElement.addEventListener('pointermove', event => {
		if (!drag || event.pointerId !== drag.pointerId)
			return;
		event.preventDefault();
		const pos = clampPosition(event.clientX - drag.dx, event.clientY - drag.dy);
		windowElement.style.left = `${pos.left}px`;
		windowElement.style.top = `${pos.top}px`;
	});
	handleElement.addEventListener('pointerup', endDrag);
	handleElement.addEventListener('pointercancel', endDrag);
}

function toggleLocoWindow(force) {
	if (!locoControlWindow)
		return;
	locoWindowVisible = force !== undefined ? force : !locoWindowVisible;
	locoControlWindow.style.display = locoWindowVisible ? 'flex' : 'none';
	const link = document.querySelector('.leaflet-sidebar-tabs a[href="#locoControlTab"]');
	if (link && link.parentElement)
		link.parentElement.classList.toggle('locoWindowActive', locoWindowVisible);
	clearInterval(locoControlRefreshIntervalId);
	locoControlRefreshIntervalId = null;
	if (locoWindowVisible) {
		updateLocoList();
		updateLocoDisplay();
		locoControlRefreshIntervalId = setInterval(updateLocoDisplay, 1000 / 9);
	}
}

document.addEventListener('click', event => {
	const link = event.target && event.target.closest
		? event.target.closest('.leaflet-sidebar-tabs a[href="#locoControlTab"]')
		: null;
	if (!link)
		return;
	event.preventDefault();
	event.stopPropagation();
	event.stopImmediatePropagation();
	toggleLocoWindow();
}, true);

locoIdSelect.addEventListener('change', updateLocoDisplay);
if (locoWindowCloseButton !== null)
	locoWindowCloseButton.addEventListener('click', () => toggleLocoWindow(false));
if (locoControlWindow) {
	makeFloatingWindowDraggable(
		locoControlWindow,
		locoControlWindow.querySelector('.locoWindowHeader'),
		'gorka.window.loco.v1');
}

function sendLocoCommand(command) {
	const guid = getControlledLocoGuid();
	if (guid) {
		fetch(new URL(`/car/${guid}/control?${command}`, location), { method: 'POST' })
			.catch(error => console.warn('Loco command failed', error));
	}
}

function rangeCommandSender(parameter, output) {
	return e => {
		const percent = Number(e.target.value) || 0;
		if (output)
			output.textContent = `${percent}%`;
		sendLocoCommand(`${parameter}=${percent / 100}`);
	};
}

function bindRangeEditing(input, setEditing) {
	const end = () => {
		if (!setEditing(false))
			return;
		updateLocoDisplay();
	};
	input.addEventListener('pointerdown', () => setEditing(true));
	input.addEventListener('pointerup', end);
	input.addEventListener('pointercancel', end);
	input.addEventListener('blur', end);
}

bindRangeEditing(locoTrainBrakeInput, state => { if (state) locoTrainBrakeEditing = true; else { const was = locoTrainBrakeEditing; locoTrainBrakeEditing = false; return was; } });
bindRangeEditing(locoIndependentBrakeInput, state => { if (state) locoIndependentBrakeEditing = true; else { const was = locoIndependentBrakeEditing; locoIndependentBrakeEditing = false; return was; } });
bindRangeEditing(locoThrottleInput, state => { if (state) locoThrottleEditing = true; else { const was = locoThrottleEditing; locoThrottleEditing = false; return was; } });

locoTrainBrakeInput.addEventListener('input', rangeCommandSender('trainBrake', locoControlTrainBrakeValue));
locoIndependentBrakeInput.addEventListener('input', rangeCommandSender('independentBrake', locoControlIndependentBrakeValue));
locoThrottleInput.addEventListener('input', rangeCommandSender('throttle', locoControlThrottleValue));

locoReverserReverseButton.addEventListener('click', () => sendLocoCommand('reverser=0'));
locoReverserNeutralButton.addEventListener('click', () => sendLocoCommand('reverser=0.5'));
locoReverserForwardButton.addEventListener('click', () => sendLocoCommand('reverser=1'));
if (locoControlEngineButton) {
	locoControlEngineButton.addEventListener('click', () => {
		const carId = `L-${locoIdSelect.value}`;
		const carData = locoIdSelect.value ? allCarData.get(carId) : null;
		if (!carData || !carData.canBeControlled)
			return;
		const targetOn = carData.engineOn !== true;
		locoEnginePending = true;
		locoEnginePendingTarget = targetOn;
		locoControlEngineButton.disabled = true;
		locoControlEngineButton.textContent = targetOn ? TXT('Запуск…', 'Starting…') : TXT('Остановка…', 'Stopping…');
		sendLocoCommand(`engine=${targetOn ? 1 : 0}`);
		clearTimeout(locoEnginePendingTimer);
		locoEnginePendingTimer = setTimeout(() => {
			locoEnginePending = false;
			locoEnginePendingTarget = null;
			updateLocoDisplay();
		}, 6500);
	});
}
locoControlCoupleButton.addEventListener('click', () => sendLocoCommand('couple=0'));
locoControlUncoupleButton.addEventListener('click', () => sendLocoCommand(`uncouple=${locoControlUncoupleSelect.value}`));
function localizeLocoPanel() {
	const set = (id, ru, en) => {
		const element = document.getElementById(id);
		if (element !== null)
			element.textContent = TXT(ru, en);
	};
	set('locoControlTitle', 'Локомотив', 'Locomotive');
	set('locoControlEmpty', 'Нет управляемых локомотивов', 'No controllable locomotives');
	set('locoControlLocoLabel', 'L-', 'L-');
	set('locoControlSpeedLabel', 'Скорость', 'Speed');
	set('locoControlBrakePipeLabel', 'Тормозная магистраль', 'Brake pipe');
	set('locoControlThrottleLabel', 'Тяга', 'Throttle');
	set('locoControlIndependentBrakeLabel', 'Независимый тормоз', 'Ind. brake');
	set('locoControlTrainBrakeLabel', 'Тормоз поезда', 'Train brake');
	set('locoControlReverserLabel', 'Реверс', 'Reverser');
	set('locoControlNeutralLabel', 'N', 'N');
	set('locoControlCouplingLabel', 'Сцепка', 'Coupling');
	set('locoControlCoupleButton', 'Сцепить', 'Couple');
	set('locoControlUncoupleButton', 'Расцепить', 'Uncouple');
	set('locoControlSlipChip', 'Проскальзывание', 'Slipping');
	set('locoControlHandbrakeChip', 'Ручник', 'Handbrake');
	if (locoControlEngineButton !== null)
		locoControlEngineButton.textContent = TXT('Запустить', 'Start engine');
	if (locoReverserReverseButton !== null)
		locoReverserReverseButton.title = TXT('Назад', 'Reverse');
	if (locoReverserForwardButton !== null)
		locoReverserForwardButton.title = TXT('Вперёд', 'Forward');
}
localizeLocoPanel();


/////////////////////
// shared map drawings (whiteboard)

let drawingsState = { revision: -1, items: [] };
const drawingLayers = new Map();
const drawingRenderer = L.svg({ pane: 'gorkaDrawingsPane' });
const drawingsLayerGroup = L.layerGroup().addTo(map);
let drawingTool = null;
let drawingOverlay = null;
let drawingStroke = null;
let drawingTextInput = null;
let drawingHint = null;
let drawingItemCount = null;
const drawingColorInputDefault = '#ff5252';

function escapeDrawingText(value) {
	return String(value || '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

function drawingColor() {
	const input = document.getElementById('drawColorInput');
	return input && /^#[0-9a-fA-F]{6}$/.test(input.value) ? input.value : drawingColorInputDefault;
}

function drawingWidth() {
	const input = document.getElementById('drawWidthInput');
	const value = Number(input ? input.value : 4);
	return Number.isFinite(value) ? Math.max(1, Math.min(16, value)) : 4;
}

function createDrawingLayer(item) {
	if (!item || typeof item !== 'object')
		return null;
	const color = /^#[0-9a-fA-F]{6}$/.test(item.color || '') ? item.color : drawingColorInputDefault;
	const width = Math.max(1, Math.min(16, Number(item.width) || 4));
	if (item.kind === 'text') {
		const lat = Number(item.lat);
		const lng = Number(item.lng);
		if (!Number.isFinite(lat) || !Number.isFinite(lng))
			return null;
		const fontSize = Math.max(12, Math.min(48, 10 + width * 3));
		const html = `<span class="mapDrawingText" style="color:${color};font-size:${fontSize}px">${escapeDrawingText(item.text)}</span>`;
		return L.marker([lat, lng], {
			interactive: false,
			keyboard: false,
			pane: 'gorkaDrawingsPane',
			icon: L.divIcon({
				className: 'mapDrawingTextIcon',
				html,
				iconSize: null,
				iconAnchor: [0, 0],
			}),
		});
	}
	if (item.kind === 'path') {
		const points = Array.isArray(item.points)
			? item.points
				.filter(pair => Array.isArray(pair) && pair.length >= 2)
				.map(pair => [Number(pair[0]), Number(pair[1])])
				.filter(pair => Number.isFinite(pair[0]) && Number.isFinite(pair[1]))
			: [];
		if (points.length < 2)
			return null;
		return L.polyline(points, {
			color,
			weight: width,
			opacity: 0.9,
			lineCap: 'round',
			lineJoin: 'round',
			interactive: false,
			renderer: drawingRenderer,
		});
	}
	return null;
}

function updateDrawItemCount() {
	if (drawingItemCount === null)
		return;
	const count = drawingsState.items.length;
	drawingItemCount.textContent = TXT(`Рисунков: ${count}`, `Drawings: ${count}`);
}

function renderDrawings() {
	drawingsLayerGroup.clearLayers();
	drawingLayers.clear();
	for (const item of drawingsState.items) {
		const layer = createDrawingLayer(item);
		if (layer === null)
			continue;
		drawingsLayerGroup.addLayer(layer);
		if (item.id)
			drawingLayers.set(item.id, layer);
	}
	updateDrawItemCount();
}

function applyDrawingsState(data) {
	if (!data || !Array.isArray(data.items))
		return;
	const revision = Number.isFinite(Number(data.revision)) ? Number(data.revision) : 0;
	if (revision === drawingsState.revision)
		return;
	drawingsState = {
		revision,
		items: data.items.filter(item => item && typeof item === 'object'),
	};
	renderDrawings();
}

function drawEventLatLng(event) {
	const rect = map.getContainer().getBoundingClientRect();
	const point = L.point(event.clientX - rect.left, event.clientY - rect.top);
	return map.containerPointToLatLng(point);
}

async function sendDrawingAdd(payload) {
	try {
		const response = await fetch(new URL('/drawings/add', location), {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(payload),
		});
		const data = await response.json().catch(() => null);
		if (!response.ok)
			throw new Error((data && data.error) || `HTTP ${response.status}`);
		if (data)
			applyDrawingsState(data);
	} catch (error) {
		showRouteBanner(TXT(`Не удалось добавить рисунок: ${error.message}`, `Failed to add drawing: ${error.message}`), 'error', 6000);
	}
}

async function sendDrawingDelete(id) {
	try {
		const response = await fetch(new URL('/drawings/delete', location), {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ id }),
		});
		const data = await response.json().catch(() => null);
		if (!response.ok)
			throw new Error((data && data.error) || `HTTP ${response.status}`);
		if (data)
			applyDrawingsState(data);
	} catch (error) {
		showRouteBanner(TXT(`Не удалось удалить рисунок: ${error.message}`, `Failed to delete drawing: ${error.message}`), 'error', 6000);
	}
}

async function clearDrawings() {
	if (!window.confirm(TXT('Очистить все рисунки на карте?', 'Clear all drawings on the map?')))
		return;
	try {
		const response = await fetch(new URL('/drawings/clear', location), {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ scope: 'all' }),
		});
		const data = await response.json().catch(() => null);
		if (!response.ok)
			throw new Error((data && data.error) || `HTTP ${response.status}`);
		if (data)
			applyDrawingsState(data);
	} catch (error) {
		showRouteBanner(TXT(`Не удалось очистить рисунки: ${error.message}`, `Failed to clear drawings: ${error.message}`), 'error', 6000);
	}
}

function cancelDrawingStroke() {
	if (drawingStroke !== null && drawingStroke.preview)
		map.removeLayer(drawingStroke.preview);
	drawingStroke = null;
}

function updateDrawingHint() {
	if (drawingHint === null)
		return;
	if (drawingTool === 'pen')
		drawingHint.textContent = TXT('Кисть: зажмите кнопку мыши и рисуйте на карте.', 'Pen: hold the mouse button and draw on the map.');
	else if (drawingTool === 'text')
		drawingHint.textContent = TXT('Текст: введите надпись и кликните по карте.', 'Text: enter a label and click the map.');
	else if (drawingTool === 'eraser')
		drawingHint.textContent = TXT('Ластик: кликните по рисунку или надписи, чтобы удалить.', 'Eraser: click a drawing or label to remove.');
	else
		drawingHint.textContent = TXT('Выберите инструмент, чтобы рисовать на карте. Рисунки видят все диспетчеры.', 'Choose a tool to draw on the map. All dispatchers see the drawings.');
	const textRow = document.getElementById('drawTextRow');
	if (textRow !== null)
		textRow.style.display = drawingTool === 'text' ? 'block' : 'none';
}

function setDrawingTool(tool) {
	const next = tool === drawingTool ? null : tool;
	cancelDrawingStroke();
	drawingTool = next;
	for (const [id, name] of [
		['drawPenButton', 'pen'],
		['drawTextButton', 'text'],
		['drawEraserButton', 'eraser'],
	]) {
		const button = document.getElementById(id);
		if (button !== null)
			button.classList.toggle('drawToolActive', drawingTool === name);
	}
	updateDrawingHint();
	if (drawingTool === null) {
		if (drawingOverlay !== null) {
			drawingOverlay.className = 'drawOverlay';
		}
		return;
	}
	const overlay = ensureDrawOverlay();
	overlay.className = `drawOverlay drawOverlayActive drawTool${drawingTool === 'pen' ? 'Pen' : drawingTool === 'text' ? 'Text' : 'Eraser'}`;
	if (drawingTool === 'text' && drawingTextInput !== null)
		drawingTextInput.focus();
}

function nearestDrawingAt(latlng) {
	const point = map.latLngToContainerPoint(latlng);
	let bestId = null;
	let bestDistance = Infinity;
	for (const item of drawingsState.items) {
		if (item.kind === 'text') {
			const p = map.latLngToContainerPoint([Number(item.lat), Number(item.lng)]);
			const distance = p.distanceTo(point);
			if (distance < 32 && distance < bestDistance) {
				bestDistance = distance;
				bestId = item.id;
			}
		} else if (item.kind === 'path' && Array.isArray(item.points)) {
			let prev = null;
			for (const pair of item.points) {
				if (!Array.isArray(pair) || pair.length < 2)
					continue;
				const current = map.latLngToContainerPoint([Number(pair[0]), Number(pair[1])]);
				if (prev !== null) {
					const dx = current.x - prev.x;
					const dy = current.y - prev.y;
					const lenSq = dx * dx + dy * dy;
					const t = lenSq === 0 ? 0 : Math.max(0, Math.min(1, ((point.x - prev.x) * dx + (point.y - prev.y) * dy) / lenSq));
					const cx = prev.x + t * dx;
					const cy = prev.y + t * dy;
					const distance = Math.hypot(point.x - cx, point.y - cy);
					if (distance < 14 + (Number(item.width) || 4) && distance < bestDistance) {
						bestDistance = distance;
						bestId = item.id;
					}
				}
				prev = current;
			}
		}
	}
	return bestId;
}

function handleDrawPointerDown(event) {
	if (!drawingTool)
		return;
	event.preventDefault();
	const latlng = drawEventLatLng(event);
	if (drawingTool === 'text') {
		const text = drawingTextInput !== null ? drawingTextInput.value.trim() : '';
		if (!text) {
			showRouteBanner(TXT('Введите текст надписи.', 'Enter label text.'), 'error', 4000);
			if (drawingTextInput !== null)
				drawingTextInput.focus();
			return;
		}
		sendDrawingAdd({
			kind: 'text',
			text,
			lat: Number(latlng.lat.toFixed(6)),
			lng: Number(latlng.lng.toFixed(6)),
			color: drawingColor(),
			width: drawingWidth(),
		});
		return;
	}
	if (drawingTool === 'eraser') {
		const id = nearestDrawingAt(latlng);
		if (id)
			sendDrawingDelete(id);
		return;
	}
	if (drawingTool === 'pen') {
		cancelDrawingStroke();
		drawingStroke = {
			pointerId: event.pointerId,
			points: [latlng],
			preview: L.polyline([latlng], {
				color: drawingColor(),
				weight: drawingWidth(),
				opacity: 0.9,
				lineCap: 'round',
				lineJoin: 'round',
				interactive: false,
				renderer: drawingRenderer,
			}).addTo(map),
		};
		try {
			if (drawingOverlay.setPointerCapture)
				drawingOverlay.setPointerCapture(event.pointerId);
		} catch (error) {
			// Synthetic/unsupported pointer events cannot be captured.
		}
	}
}

function handleDrawPointerMove(event) {
	if (drawingStroke === null || event.pointerId !== drawingStroke.pointerId)
		return;
	event.preventDefault();
	const latlng = drawEventLatLng(event);
	const last = drawingStroke.points[drawingStroke.points.length - 1];
	if (last && map.latLngToContainerPoint(last).distanceTo(map.latLngToContainerPoint(latlng)) < 2)
		return;
	if (drawingStroke.points.length >= 2000)
		return;
	drawingStroke.points.push(latlng);
	drawingStroke.preview.setLatLngs(drawingStroke.points);
}

function handleDrawPointerUp(event) {
	if (drawingStroke === null || event.pointerId !== drawingStroke.pointerId)
		return;
	event.preventDefault();
	const stroke = drawingStroke;
	drawingStroke = null;
	if (stroke.preview)
		map.removeLayer(stroke.preview);
	if (stroke.points.length < 2)
		return;
	sendDrawingAdd({
		kind: 'path',
		points: stroke.points.map(p => [Number(p.lat.toFixed(6)), Number(p.lng.toFixed(6))]),
		color: drawingColor(),
		width: drawingWidth(),
	});
}

function ensureDrawOverlay() {
	if (drawingOverlay !== null)
		return drawingOverlay;
	drawingOverlay = document.createElement('div');
	drawingOverlay.id = 'drawOverlay';
	drawingOverlay.className = 'drawOverlay';
	document.body.appendChild(drawingOverlay);
	drawingOverlay.addEventListener('pointerdown', handleDrawPointerDown);
	drawingOverlay.addEventListener('pointermove', handleDrawPointerMove);
	drawingOverlay.addEventListener('pointerup', handleDrawPointerUp);
	drawingOverlay.addEventListener('pointercancel', handleDrawPointerUp);
	window.addEventListener('pointerup', handleDrawPointerUp);
	window.addEventListener('pointercancel', handleDrawPointerUp);
	return drawingOverlay;
}

function localizeDrawPanel() {
	const set = (id, ru, en) => {
		const element = document.getElementById(id);
		if (element !== null)
			element.textContent = TXT(ru, en);
	};
	set('drawTitle', 'Рисование', 'Drawing');
	set('drawPenButton', 'Кисть', 'Pen');
	set('drawTextButton', 'Текст', 'Text');
	set('drawEraserButton', 'Ластик', 'Eraser');
	set('drawColorLabel', 'Цвет', 'Color');
	set('drawWidthLabel', 'Толщина', 'Width');
	set('drawClearAllButton', 'Очистить всё', 'Clear all');
	drawingTextInput = document.getElementById('drawTextInput');
	drawingHint = document.getElementById('drawHint');
	drawingItemCount = document.getElementById('drawItemCount');
	if (drawingTextInput !== null)
		drawingTextInput.placeholder = TXT('Текст надписи…', 'Label text…');
	const colorInput = document.getElementById('drawColorInput');
	if (colorInput !== null && !/^#[0-9a-fA-F]{6}$/.test(colorInput.value))
		colorInput.value = drawingColorInputDefault;
	const widthInput = document.getElementById('drawWidthInput');
	const widthValue = document.getElementById('drawWidthValue');
	if (widthInput !== null && widthValue !== null) {
		widthValue.textContent = widthInput.value;
		widthInput.addEventListener('input', () => { widthValue.textContent = widthInput.value; });
	}
	const pen = document.getElementById('drawPenButton');
	const text = document.getElementById('drawTextButton');
	const eraser = document.getElementById('drawEraserButton');
	if (pen !== null) pen.addEventListener('click', () => setDrawingTool('pen'));
	if (text !== null) text.addEventListener('click', () => setDrawingTool('text'));
	if (eraser !== null) eraser.addEventListener('click', () => setDrawingTool('eraser'));
	const clear = document.getElementById('drawClearAllButton');
	if (clear !== null) clear.addEventListener('click', clearDrawings);
	updateDrawingHint();
	updateDrawItemCount();
}

localizeDrawPanel();
sidebar.on('content', e => {
	if (e.id !== 'drawTab' && drawingTool !== null)
		setDrawingTool(null);
});
sidebar.on('closing', () => {
	if (drawingTool !== null)
		setDrawingTool(null);
});


/////////////////////
// cars

const carWidthMeters = 3;
const carWidthPx = 20;
const svgPixelsPerMeter = carWidthPx / 3;

const allCarData = new Map();
const carMarkers = new Map();
// Rendered car positions. The server sends positions at ~10 Hz; the map eases
// each marker towards the newest position so movement stays smooth.
const carRenderPositions = new Map();
let carAnimationHandle = null;
let carAnimationTime = 0;
const carHtmlCache = new Map();
// car highlighted on the map after being clicked/followed
let selectedCarId = null;
// selected locos for zoom-based scaling
const selectedLocos = new Set();

function getCarColor(carId) {
	const jobId = carJobIds.get(carId);

	switch (getCarColorMode()) {
		case 'jobId':
			return jobId ? colorByHashing(jobId) : 'gray';
		case 'jobType':
			return jobId ? colorForJobType(jobId) : 'gray';
		case 'destination':
			return jobId ? colorForJobDestination(jobId) : 'gray';
		case 'carType':
			return colorByHashing(carId.slice(0, 3));
	}
}

function updateCarColor(carId) {
	const carMarker = carMarkers.get(carId);
	const rect = carMarker.getElement().querySelector('rect.carBody');
	if (rect)
		rect.setAttribute('fill', getCarColor(carId));
}

function updateAllCarColors() {
	carMarkers.forEach((_, carId) => updateCarColor(carId));
}

const locoShapeNoseDepth = 10;

function createCarShape(carId, carData) {
	const isLoco = carId.slice(0, 2) == 'L-';
	const lengthPx = carData.length * svgPixelsPerMeter;
	const svg = isLoco
		? `<polygon points="${-lengthPx / 2},-${carWidthPx / 2} ${-lengthPx / 2},${carWidthPx / 2} ${lengthPx / 2 - locoShapeNoseDepth},${carWidthPx / 2} ${lengthPx / 2},0 ${lengthPx / 2 - locoShapeNoseDepth},-${carWidthPx / 2}" fill="goldenrod" fill-opacity="70%" stroke="black" stroke-width="1%"/>`
		: `<rect class="carBody" x="${-lengthPx / 2}" y="-10" width="${lengthPx}" height="20" fill-opacity="70%" stroke="black" stroke-width="1%"/>`;
	const handbrakeFrame = carData.handbrake
		? `<rect class="carHandbrakeFrame" x="${-lengthPx / 2 + 0.5}" y="-8" width="${lengthPx - 1}" height="16" fill="none" stroke="#e53935" stroke-width="1.6" stroke-dasharray="5 3"/>`
		: '';
	const frame = carId === selectedCarId
		? `<rect class="carSelectionFrame" x="${-lengthPx / 2 - 0.5}" y="-9" width="${lengthPx + 1}" height="18" fill="none" stroke="#b8f5c8" stroke-width="1.2"/>`
		: '';
	return svg + handbrakeFrame + frame;
}

function createCarLabel(carId, carData) {
	const isLoco = carId.slice(0, 2) == 'L-';
	const jobId = carJobIds.get(carId);
	const lengthPx = carData.length * svgPixelsPerMeter;
	const rotation = carData.rotation >= 180 ? 'rotate(180)' : '';
	if (isLoco)
		return `<text transform="translate(-3 0) ${rotation}" text-anchor="middle" dominant-baseline="central" font-size="12" font-weight="bold">${carId}</text>`;
	const jobIdLabel =
		!jobId ? ""
			: jobId.split('-').length == 3 ? jobId.slice(-5, -3) + jobId.slice(-2)
				: jobId.split('-').join('');
	// A bold green dot marks cars whose job is currently active (in progress).
	const carJob = jobId ? allJobData.get(jobId) : undefined;
	const hasActiveJobDot = carJob !== undefined && carJob.isActive === true;
	const activeJobDot = hasActiveJobDot
		? `<tspan dx="3" fill="#22c55e" stroke="#0b3b1f" stroke-width="0.6" paint-order="stroke" font-weight="bold">●</tspan>`
		: '';
	const jobIdText = `<text x="${-lengthPx / 2 + 5}" transform="${rotation}" dominant-baseline="central" font-size="16" font-weight="bold" fill="#0b0b0b" stroke="#808080" stroke-width="2" stroke-linejoin="round" paint-order="stroke">${jobIdLabel}${activeJobDot}</text>`
	// The right-hand slot shows the value picked in the "Показывать" dropdown:
	// the destination track from the job (e.g. HB-1S), the destination marking
	// from the table (e.g. 01) or the car number (e.g. 685). All values use the
	// same font as the job label so they are readable from a distance.
	const destinationTrack = destinationTrackForCar(carId);
	const destinationYard = carData.destinationYardId
		|| (destinationTrack ? destinationTrack.split('-')[0] : null);
	const destinationMark = destinationYard ? destinationMarks.get(destinationYard) : undefined;
	const carNumber = carId.slice(-3);

	let rightLabel;
	if (destinationDisplayMode === 'station') {
		rightLabel = destinationTrack || destinationYard || undefined;
	} else if (destinationDisplayMode === 'mark') {
		rightLabel = destinationMark;
	}
	if (rightLabel === undefined)
		rightLabel = carNumber;

	// Yellow is used only for the table marking (01); the station track and the
	// car number are shown in the same black style as the car number.
	const rightLabelHighlighted = destinationDisplayMode === 'mark' && destinationMark !== undefined;
	const rightLabelFill = rightLabelHighlighted ? '#ffd54a' : '#0b0b0b';
	const rightLabelStroke = rightLabelHighlighted ? '#1b1b1b' : '#808080';

	// Long station identifiers (HB-1S) keep the 16 px font height but may be
	// squeezed horizontally so they never overlap the job label. Short values
	// (01, 685) keep their natural width.
	const jobLabelWidth = jobIdLabel.length * 9.8 + (hasActiveJobDot ? 12.6 : 0);
	const rightAnchorX = lengthPx / 2 - 5;
	const jobLabelEndX = -lengthPx / 2 + 5 + jobLabelWidth;
	const availableWidth = Math.max(8, rightAnchorX - jobLabelEndX - 2);
	const estimatedWidth = rightLabel.length * 8.9;
	const textLengthAttr = estimatedWidth > availableWidth
		? ` textLength="${availableWidth.toFixed(1)}" lengthAdjust="spacingAndGlyphs"`
		: '';
	const rightLabelText =
		`<text transform="${rotation} translate(${rightAnchorX})" text-anchor="end" dominant-baseline="central" font-size="16" font-weight="bold" fill="${rightLabelFill}" stroke="${rightLabelStroke}" stroke-width="2" stroke-linejoin="round" paint-order="stroke"${textLengthAttr}>${rightLabel}</text>`;

	return jobIdText + rightLabelText;
}

function createCarOverlay(carId, carData) {
	const lengthPx = carData.length * svgPixelsPerMeter;
	const carCanvasMajor = Math.sqrt(lengthPx / 2 * lengthPx / 2 + carWidthPx / 2 * carWidthPx / 2);
	const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
	svg.setAttribute('id', carId);
	svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
	svg.setAttribute('viewBox', `${-carCanvasMajor} ${-carWidthPx / 2} ${carCanvasMajor * 2} ${carWidthPx}`);
	svg.classList.add('car-overlay');
	return svg
}

function updateCarMarker(carId) {
	const marker = carMarkers.get(carId);
	if (!marker)
		return;
	const carData = allCarData.get(carId);
	if (!carData)
		return;

	if (!carRenderPositions.has(carId)) {
		carRenderPositions.set(carId, {
			lat: carData.position[0],
			lon: carData.position[1],
			rotation: carData.rotation,
		});
		marker.setBounds(getCarOverlayBounds(carId, carData));
		marker.setRotationAngle(carData.rotation - 90);
	}

	// Replacing innerHTML on every position update removes the element the
	// pointer is currently over. Moving cars then swallow every other click
	// (especially in handbrake mode). Only rebuild the SVG when the rendered
	// content actually changed; position/rotation are handled by the animation.
	const html = createCarShape(carId, carData) + createCarLabel(carId, carData);
	const element = marker.getElement();
	if (carHtmlCache.get(carId) !== html || element.childElementCount === 0) {
		element.innerHTML = html;
		carHtmlCache.set(carId, html);
	}
	updateCarColor(carId);
	startCarAnimation();
}

function startCarAnimation() {
	if (carAnimationHandle !== null)
		return;
	carAnimationTime = performance.now();
	carAnimationHandle = requestAnimationFrame(animateCars);
}

// Eases every marker towards its newest server position. The loop stops as
// soon as every car is at its target, so idle maps cost nothing.
function animateCars(now) {
	carAnimationHandle = null;
	const dt = Math.min(0.25, Math.max(0.001, (now - carAnimationTime) / 1000));
	carAnimationTime = now;
	const k = 1 - Math.exp(-dt / 0.12);
	let active = false;

	for (const [carId, marker] of carMarkers) {
		const carData = allCarData.get(carId);
		const rendered = carRenderPositions.get(carId);
		if (!carData || !rendered)
			continue;

		const targetLat = carData.position[0];
		const targetLon = carData.position[1];
		const dLat = targetLat - rendered.lat;
		const dLon = targetLon - rendered.lon;
		const targetRotation = carData.rotation;
		const dRot = ((targetRotation - rendered.rotation + 540) % 360) - 180;

		if (Math.abs(dLat) < 1e-7 && Math.abs(dLon) < 1e-7 && Math.abs(dRot) < 0.05)
			continue;

		rendered.lat += dLat * k;
		rendered.lon += dLon * k;
		rendered.rotation += dRot * k;

		const closeToTarget = Math.abs(targetLat - rendered.lat) < 1e-7
			&& Math.abs(targetLon - rendered.lon) < 1e-7
			&& Math.abs(dRot) < 0.05;
		if (closeToTarget) {
			rendered.lat = targetLat;
			rendered.lon = targetLon;
			rendered.rotation = targetRotation;
		} else {
			active = true;
		}

		marker.setBounds(getCarOverlayBounds(carId, carData));
		marker.setRotationAngle(rendered.rotation - 90);
	}

	if (active)
		carAnimationHandle = requestAnimationFrame(animateCars);
}

function getCarOverlayBounds(carId, carData) {
	const rendered = carRenderPositions.get(carId);
	const position = rendered ? [rendered.lat, rendered.lon] : carData.position;
	// If this is a selected loco, apply zoom-based scaling factor to make it more visible
	// We dont need to check if it's a loco here because only locos can (should) be in selectedLocos, so non-locos will always have a factor of 1
	const factor = selectedLocos.has(carId) ? scaleMarkerFactor : 1;
	const length = metersToDegrees * carData.length * factor;
	const width = metersToDegrees * carWidthMeters * factor;
	return [[position[0] - width / 2, position[1] - length / 2], [position[0] + width / 2, position[1] + length / 2]];
}

function createNewCar(carId, carData) {
	allCarData.set(carId, carData);
	createCarRow(carId);
	const overlay = L.svgOverlay(
		createCarOverlay(carId, carData),
		getCarOverlayBounds(carId, carData),
		{ interactive: true, bubblingMouseEvents: false, pane: 'gorkaObjectsPane' })
		.addEventListener('click', e => {
			if (humpPrepareMode) {
				prepareTrain(carId);
				return;
			}

			if (humpTrainPickMode) {
				selectHumpTrain(carId);
				return;
			}

			if (trainInfoMode) {
				calculateTrainInfo(carId);
				setTrainInfoMode(false);
				return;
			}

			if (handbrakeMode || handbrakeKeyDown || (e.originalEvent && e.originalEvent.ctrlKey)) {
				toggleCarHandbrake(carId);
				return;
			}

			// A single click only selects the car (and highlights its job
			// rows). Two clicks on the same car within the double-click window
			// start following it. This is detected manually because selecting a
			// car re-renders its SVG, which can prevent the browser's native
			// dblclick event from firing.
			const now = Date.now();
			if (lastCarClick.carId === carId && now - lastCarClick.time <= 500) {
				lastCarClick = { carId: null, time: 0 };
				followCar(carId, true);
				return;
			}

			lastCarClick = { carId, time: now };
			if (markerToFollow !== undefined)
				stopFollowing();
			selectCar(carId, true);
		})
		.addEventListener('mouseover', e => updateCarSpeedTooltip(carId, e))
		.addEventListener('mousemove', e => updateCarSpeedTooltip(carId, e))
		.addEventListener('mouseout', () => hideCarSpeedTooltip())
		.addTo(map);
	carMarkers.set(carId, overlay);
	updateCarMarker(carId);
}

function updateCar(carId, carData) {
	allCarData.set(carId, carData);
	updateCarRow(carId);
	updateCarMarker(carId);
}

function removeCar(carId) {
	if (selectedCarId === carId)
		selectedCarId = null;
	removeCarRow(carId);
	const marker = carMarkers.get(carId);
	if (marker) {
		marker.remove();
		carMarkers.delete(carId);
	}
	carHtmlCache.delete(carId);
	carRenderPositions.delete(carId);
	allCarData.delete(carId);
}

function updateAllCars(updateCarData) {
	Object.entries(updateCarData).forEach(([carId, carData]) => {
		if (!carMarkers.has(carId))
			createNewCar(carId, carData);
		else
			updateCar(carId, carData);
	});
	for ([carId, _] of carMarkers)
		if (!updateCarData[carId])
			removeCar(carId);
	updateLocoList();
	updateLocoListSidebar();
	// Remove any selected locos that are no longer present
	for (const id of Array.from(selectedLocos))
		if (!allCarData.has(id))
			selectedLocos.delete(id);
}

function updateCars(cars) {
	Object.entries(cars).forEach(([carId, carData]) =>
		updateCar(carId, carData));
}

/////////////////////
// locos

let scaleMarkerFactor = 1;
map.on('zoomend', function () {
	updatescaleMarkerFactor();
});

function updatescaleMarkerFactor() {
	const zoom = map.getZoom();
	// Note, after _much fiddling_ with different formulas, (including bitwise operators)
	// Simple 2 to the power of "zoom difference" seemed the best
	scaleMarkerFactor = zoom > initialZoom ? 1 : (2 ** (initialZoom - zoom));
	if (loggingEnabled)
		console.info('Map Zoom:', zoom, 'Scale Factor:', scaleMarkerFactor);

	// update bounds only for selected locos to minimize work and avoid changing non-selected markers
	Array.from(selectedLocos).forEach(id => {
		const marker = carMarkers.get(id);
		const carData = allCarData.get(id);
		if (marker && carData)
			marker.setBounds(getCarOverlayBounds(id, carData));
	});

	if (playerScalingEnabled) {
		playerMarkers.forEach(({ overlay, position }) => {
			overlay.setBounds(getPlayerOverlayBounds(position));
		});
	}

	// Signal icons use a fixed pixel size and are not recreated on zoom:
	// recreating ~1900 DOM markers on every zoomend caused visible freezes.
}

// Update the loco selection sidebar. Shows ordered list of L- IDs with checkboxes.
function updateLocoListSidebar() {
	if (!locoListBody)
		return;
	// clear existing
	locoListBody.replaceChildren();

	const locoIds = Array.from(allCarData.keys())
		.filter(id => id.slice(0, 2) == 'L-')
		.sort((a, b) => a.localeCompare(b));
	// build rows using simple HTML to keep logic concise
	const frag = document.createDocumentFragment();
	for (const locoId of locoIds) {
		const row = document.createElement('tr');
		const idCell = document.createElement('td');
		idCell.textContent = locoId;
		const selectCell = document.createElement('td');
		selectCell.innerHTML = `<input type="checkbox" data-loco-id="${locoId}" ${selectedLocos.has(locoId) ? 'checked' : ''}>`;
		row.appendChild(idCell);
		row.appendChild(selectCell);
		frag.appendChild(row);
	}
	locoListBody.appendChild(frag);

	// use event delegation for checkbox changes (single listener)
	if (!locoListBody._hasDelegatedLocoListener) {
		locoListBody.addEventListener('change', e => {
			const target = e.target;
			if (target && target.matches('input[type=checkbox][data-loco-id]')) {
				const locoId = target.getAttribute('data-loco-id');
				if (target.checked) selectedLocos.add(locoId); else selectedLocos.delete(locoId);
				const marker = carMarkers.get(locoId);
				const carData = allCarData.get(locoId);
				if (loggingEnabled)
					console.info('Loco data', carData);
				if (marker && carData) marker.setBounds(getCarOverlayBounds(locoId, carData));
			}
		});
		locoListBody._hasDelegatedLocoListener = true;
	}
}

/////////////////////
// junction + signal + loco + validator + player search

const input = document.getElementById('searchInput');
const resultsList = document.getElementById('searchResults');

let stationValidators = [];

const RECENT_GOTO_STORAGE_KEY = 'gorka.recentGoTo.v1';
let recentGoTo = [];

function loadRecentGoTo() {
	try {
		const raw = localStorage.getItem(RECENT_GOTO_STORAGE_KEY);
		if (!raw)
			return;
		const data = JSON.parse(raw);
		if (Array.isArray(data))
			recentGoTo = data
				.filter(item => item
					&& (item.type === 'validator' || item.type === 'player')
					&& typeof item.id === 'string'
					&& typeof item.label === 'string')
				.slice(0, 8);
	} catch (error) {
		console.warn('Failed to load recent destinations', error);
	}
}

function saveRecentGoTo() {
	try {
		localStorage.setItem(RECENT_GOTO_STORAGE_KEY, JSON.stringify(recentGoTo));
	} catch (error) {
		console.warn('Failed to save recent destinations', error);
	}
}

function rememberRecentGoTo(type, id, label) {
	recentGoTo = recentGoTo.filter(item => !(item.type === type && item.id === id));
	recentGoTo.unshift({ type, id, label });
	if (recentGoTo.length > 8)
		recentGoTo = recentGoTo.slice(0, 8);
	saveRecentGoTo();
}

loadRecentGoTo();

function loadStationValidators() {
	return fetch(new URL('/validators', location))
		.then(response => {
			if (!response.ok)
				throw new Error(`HTTP ${response.status}`);
			return response.json();
		})
		.then(validators => {
			stationValidators = (Array.isArray(validators) ? validators : [])
				.sort((a, b) => validatorDisplayLabel(a).localeCompare(validatorDisplayLabel(b)));
			if (document.activeElement === input && !input.value.trim())
				buildSuggestions('');
		})
		.catch(error => console.warn('Failed to load station validators', error));
}

loadStationValidators();

function validatorDisplayLabel(validator) {
	const code = validator.stationId || validator.id;
	if (validator.name && validator.name !== code)
		return `[V] ${code} — ${validator.name}`;
	return `[V] ${code}`;
}

function playerDisplayLabel(playerId) {
	return `[P] ${playerId}`;
}

function focusValidator(validator) {
	rememberRecentGoTo('validator', validator.id, validatorDisplayLabel(validator));
	stopFollowing();
	const position = validator.position;
	if (Array.isArray(position) && position.length >= 2)
		map.setView([position[0], position[1]], initialZoom);
}

function focusPlayer(playerId) {
	rememberRecentGoTo('player', playerId, playerDisplayLabel(playerId));
	stopFollowing();
	const marker = playerMarkers.get(playerId);
	if (marker)
		map.setView(marker.overlay.getBounds().getCenter(), initialZoom);
}

function searchAll(query) {
	const q = query.toLowerCase();
	const results = [];

	// Station validators
	for (const validator of stationValidators) {
		const label = validatorDisplayLabel(validator);
		if (label.toLowerCase().includes(q))
			results.push({
				label,
				go() {
					focusValidator(validator);
				}
			});
	}

	// Players
	for (const [playerId] of playerMarkers) {
		const label = playerDisplayLabel(playerId);
		if (label.toLowerCase().includes(q))
			results.push({
				label,
				go() {
					focusPlayer(playerId);
				}
			});
	}

	// Junctions — search by displayName
	for (const [jid, name] of junctionDisplayNames) {
		if (name.toLowerCase().includes(q))
			results.push({
				label: `[J] ${name}`,
				go() {
					stopFollowing();
					const junction = junctionsById.get(jid);
					if (!junction)
						return;
					const center = junction.marker.getBounds().getCenter();
					map.setView(center, initialZoom);
				}
			});
	}

	// Signals — search by ID, display name and yard
	for (const [signalId, entry] of signalMarkers) {
		const name = entry.name || signalId;
		const haystack = `${signalId} ${name} ${entry.yard || ''}`.toLowerCase();
		if (haystack.includes(q)) {
			const extra = [entry.yard, signalId].filter(Boolean).join(' ');
			results.push({
				label: `[S] ${name}${extra ? ` (${extra})` : ''}`,
				go() {
					stopFollowing();
					map.setView(entry.position, initialZoom);
				}
			});
		}
	}

	// Locos — search by loco ID (L- prefix)
	for (const [carId, carData] of allCarData) {
		if (carId.startsWith('L-') && carId.toLowerCase().includes(q))
			results.push({
				label: `[L] ${carId}`,
				go() {
					followCar(carId, false);
				}
			});
	}

	return results.sort((a, b) => a.label.localeCompare(b.label)).slice(0, 15);
}

function appendSearchSection(title) {
	const li = document.createElement('li');
	li.className = 'searchSection';
	li.textContent = title;
	resultsList.appendChild(li);
}

function appendSearchItem(label, go, setInputValue) {
	const li = document.createElement('li');
	li.textContent = label;
	li.title = label;
	li.addEventListener('mousedown', e => {
		e.preventDefault();
		input.value = setInputValue ? label : '';
		resultsList.innerHTML = '';
		go();
	});
	resultsList.appendChild(li);
}

function resolveRecentGoTo(item) {
	if (item.type === 'validator') {
		const validator = stationValidators.find(candidate => candidate.id === item.id);
		if (!validator)
			return null;
		return {
			label: validatorDisplayLabel(validator),
			go: () => focusValidator(validator)
		};
	}
	if (item.type === 'player') {
		if (!playerMarkers.has(item.id))
			return null;
		return {
			label: playerDisplayLabel(item.id),
			go: () => focusPlayer(item.id)
		};
	}
	return null;
}

function showDefaultSuggestions() {
	resultsList.innerHTML = '';

	const recentItems = recentGoTo
		.map(resolveRecentGoTo)
		.filter(item => item !== null)
		.slice(0, 8);
	if (recentItems.length > 0) {
		appendSearchSection(TXT('Недавние', 'Recent'));
		for (const item of recentItems)
			appendSearchItem(item.label, item.go, false);
	}

	if (stationValidators.length > 0) {
		appendSearchSection(TXT('Валидаторы станций', 'Station validators'));
		for (const validator of stationValidators)
			appendSearchItem(validatorDisplayLabel(validator), () => focusValidator(validator), false);
	}

	if (playerMarkers.size > 0) {
		appendSearchSection(TXT('Игроки', 'Players'));
		const playerIds = Array.from(playerMarkers.keys()).sort((a, b) => a.localeCompare(b));
		for (const playerId of playerIds)
			appendSearchItem(playerDisplayLabel(playerId), () => focusPlayer(playerId), false);
	}

	if (resultsList.childElementCount === 0)
		appendSearchSection(TXT('Нет данных', 'No data'));
}

function buildSuggestions(query) {
	if (!query) {
		showDefaultSuggestions();
		return;
	}

	resultsList.innerHTML = '';
	for (const result of searchAll(query)) {
		appendSearchItem(result.label, result.go, true);
	}
	if (resultsList.childElementCount === 0)
		appendSearchSection(TXT('Ничего не найдено', 'Nothing found'));
}

input.addEventListener('input', () => buildSuggestions(input.value));
input.addEventListener('focus', () => buildSuggestions(input.value));
input.addEventListener('click', () => buildSuggestions(input.value));

input.addEventListener('keydown', e => {
	if (e.key === 'Enter') {
		if (input.value.trim()) {
			const first = searchAll(input.value)[0];
			if (first) { first.go(); resultsList.innerHTML = ''; input.blur(); }
		}
	}
	if (e.key === 'Escape') {
		resultsList.innerHTML = '';
		input.blur();
	}
});

input.addEventListener('blur', () => {
	setTimeout(() => { resultsList.innerHTML = ''; }, 150);
});

/////////////////////
// events

function uuidv4() {
	return ([1e7] + -1e3 + -4e3 + -8e3 + -1e11).replace(/[018]/g, c =>
		(c ^ crypto.getRandomValues(new Uint8Array(1))[0] & 15 >> c / 4).toString(16)
	);
}
const sessionId = uuidv4();
const updateInterval = 100;
let updateStart;

let connectionLost = false;

function setConnectionStatus(connected) {
	const element = document.getElementById('connectionStatus');
	if (element === null)
		return;
	connectionLost = !connected;
	element.textContent = connected ? '' : TXT(
		'Нет связи с хостом, переподключение…',
		'No connection to host, reconnecting…');
	element.classList.toggle('visible', !connected);
}

window.addEventListener('offline', () => setConnectionStatus(false));
window.addEventListener('online', () => {
	const element = document.getElementById('connectionStatus');
	if (element !== null && connectionLost)
		element.classList.add('visible');
});

function updateOnce() {
	updateStart = performance.now();
	return fetch(new URL(`/updates/${sessionId}`, location))
		.then(resp => {
			if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
			setConnectionStatus(true);
			return resp.json();
		})
		.then(updateData => {
			Object.entries(updateData).forEach(([tag, data]) => {
				switch (tag) {
					case 'cars':
						updateAllCars(data);
						break;
					case 'jobs':
						updateAllJobs(data);
						break;
					case 'junctions':
						updateAllJunctions(data);
						break;
					case 'player':
						updatePlayerOverlays(data);
						break;
					case 'signals':
						updateAllSignals(data);
						break;
					case 'hump':
						applyHumpState(data);
						break;
					case 'humpExtra':
						applyHumpExtraState(data);
						break;
					case 'routeFlash':
						applyRouteFlash(data);
						break;
					case 'drawings':
						applyDrawingsState(data);
						break;
					default:
						const segments = tag.split('-');
						switch (segments[0]) {
							case 'trainset': updateCars(data); break;
							case 'carguid': updateCar(data.id, data); break;
						}
				}
			});
		})
		.then(_ => {
			if (markerToFollow)
				map.panTo(markerToFollow.getBounds().getCenter());
		});
}

function updateLoop() {
	updateOnce()
		.catch(err => {
			console.error('Update failed:', err);
			setConnectionStatus(false);
			updateStart = performance.now() - updateInterval + 1000;
		})
		.then(_ => {
			const timeToNextUpdate = Math.max(0, (updateStart + updateInterval) - performance.now());
			setTimeout(updateLoop, timeToNextUpdate);
		});
}

// Lightweight presence heartbeat: lets the host detect a closed/offline
// dispatcher even while a long-poll request is still pending server-side.
setInterval(() => {
	fetch(new URL('/ping', location), { cache: 'no-store' }).catch(() => {});
}, 5000);

/////////////////////
// signal visibility

const signalVisibility = {
	show: true,
	all: true,
	distant: true,
	yards: {}
};

function yardFromSignalId(signalId) {
	const stripped = signalId.startsWith('#') ? signalId.slice(1) : signalId;
	const part = stripped.split('-')[2];
	return part ? part.split(':')[0] : null;
}

function yardForSignal(signalId) {
	const entry = signalMarkers.get(signalId);
	if (entry && entry.yard)
		return entry.yard;
	return yardFromSignalId(signalId);
}

function applySignalVisibility() {
	syncSignalMarkers();
}

function buildSignalsSidebar(installed) {
	const content = document.getElementById('signals-sidebar-content');
	if (!content) return;

	if (!installed) {
		content.innerHTML = '<p style="margin:12px 16px;color:#888;font-style:italic;">Signals mod not installed.</p>';
		return;
	}

	const presentYards = [...new Set(
		[...signalMarkers.keys()].map(yardForSignal).filter(y => y)
	)].sort();

	presentYards.forEach(yard => { signalVisibility.yards[yard] = true; });

	const yardCheckboxes = presentYards.map(yard => `
		<label class="sig-filter-label">
			<input type="checkbox" class="sig-filter-yard" data-yard="${yard}" checked>
			<span>${yard}</span>
		</label>`).join('');

	content.innerHTML = `
		<div class="sig-filter-section">
			<label class="sig-filter-label sig-filter-master">
				<input type="checkbox" id="sig-filter-show" checked>
				<span>Show all signals</span>
			</label>
		</div>
		<div id="sig-filter-sub" class="sig-filter-section">
			<label class="sig-filter-label">
				<input type="checkbox" id="sig-filter-distant" checked>
				<span>Show Distant signals</span>
			</label>
			<div class="sig-filter-divider">Yards</div>
			<div class="sig-filter-yard-grid">
				${yardCheckboxes}
			</div>
		</div>`;

	const subSection = content.querySelector('#sig-filter-sub');
	const allSubInputs = () => subSection.querySelectorAll('input');

	const showCb = content.querySelector('#sig-filter-show');
	showCb.addEventListener('change', e => {
		signalVisibility.show = e.target.checked;
		allSubInputs().forEach(el => { el.disabled = !e.target.checked; });
		subSection.style.opacity = e.target.checked ? '' : '0.4';
		applySignalVisibility();
	});

	const distantCb = content.querySelector('#sig-filter-distant');
	distantCb.addEventListener('change', e => {
		signalVisibility.distant = e.target.checked;
		applySignalVisibility();
	});

	const yardGrid = content.querySelector('.sig-filter-yard-grid');
	yardGrid.addEventListener('change', e => {
		const cb = e.target;
		if (!cb.matches('.sig-filter-yard')) return;
		signalVisibility.yards[cb.dataset.yard] = cb.checked;
		applySignalVisibility();
	});
}

let signalsInstalled = false;

const signalsReady = junctionsReady
	.then(_ => fetch(new URL('/signals', location)))
	.then(resp => {
		if (!resp.ok) throw new Error(`Signals endpoint failed: HTTP ${resp.status} ${resp.statusText}`);
		return resp.json();
	})
	.catch(err => {
		console.error('Failed to load signal data:', err);
		return null;
	})
	.then(allSignalsData => {
		if (allSignalsData !== null) {
			signalsInstalled = true;
			Object.entries(allSignalsData).forEach(([signalId, signalData]) =>
				createSignalEntry(signalId, signalData));
			syncSignalMarkers();
		}
	});

map.on('moveend', () => syncSignalMarkers());
map.on('zoomend', () => syncSignalMarkers());

signalsReady.then(_ => {
	buildSignalsSidebar(signalsInstalled);
	syncSignalMarkers();
	updateLoop();
});
