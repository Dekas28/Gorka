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
L.control.scale().addTo(map);
const zoomHome = new L.Control.ZoomHome({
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

document.getElementById('themeDropdown')
	.addEventListener('input', e => {
		if (e.target.value === 'dark') {
			document.getElementById('map').classList.add('dark');
		} else {
			document.getElementById('map').classList.remove('dark');
		}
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
		completeButton.textContent = 'Сдать';
		completeButton.title = `Complete job ${jobId}`;
		completeButton.addEventListener('click', event => {
			event.stopPropagation();
			completeJob(jobId, completeButton);
		});
		headerTop.appendChild(completeButton);
	} else {
		const acceptButton = document.createElement('button');
		acceptButton.classList.add('jobList-acceptButton');
		acceptButton.textContent = 'Принять';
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
		case 'job not found': return 'заказ не найден';
		case 'job validator is disabled': return 'валидатор заказов отключён';
		case 'job validator is busy': return 'валидатор заказов занят, попробуйте ещё раз';
		case 'too many active jobs': return 'достигнут лимит активных заказов';
		case 'missing required license': return 'нет нужной лицензии';
		case 'job cannot be taken due to debt': return 'нельзя брать заказы из-за долга';
		case 'job is not finished': return 'заказ ещё не выполнен';
		case 'job validator not found': return 'валидатор заказов не найден';
		case 'job was not accepted by the validator': return 'валидатор не принял заказ';
		case 'internal error': return 'внутренняя ошибка';
	}
	if (message.startsWith('job is not in progress'))
		return 'заказ не в работе';
	if (message.startsWith('job is already '))
		return 'заказ уже недоступен';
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
				button.textContent = 'Принято';
				showRouteBanner(`Заказ <b>${jobId}</b> принят`, 'ok', 5000);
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
			showRouteBanner(`Не удалось принять заказ <b>${jobId}</b>: ${error.message}`, 'error', 8000);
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
				button.textContent = 'Сдано';
				showRouteBanner(`Заказ <b>${jobId}</b> сдан`, 'ok', 5000);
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
			showRouteBanner(`Не удалось сдать заказ <b>${jobId}</b>: ${error.message}`, 'error', 8000);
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
		entry.branches = data.branches;
		entry.straight = data.straight;
		return entry;
	}
	const marker = createJunctionMarker(data.position, data.jid, data.id);
	entry = {
		jid: data.jid,
		id: data.id,
		marker,
		branches: data.branches,
		straight: data.straight,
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
	const url = new URL('/junction/toggle', location);
	url.searchParams.set('jid', jid);
	return fetch(url, { method: 'POST' })
		.then(r => {
			if (r.status === 403) console.warn('No permission to toggle junction ' + jid);
			else if (r.status === 404) console.warn('Junction not found: ' + jid);

			return r.json();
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

function createJunctionShape(selectedBranch, straight) {
	return `<circle cx="0" cy="0" r="${junctionCircleRadius}" fill="red" opacity="50%"/>` +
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

function updateJunctionOverlay(jid, selectedBranch) {
	const junction = junctionsById.get(jid);
	if (!junction)
		return;

	junction.marker.getElement().innerHTML =
		createJunctionShape(selectedBranch, junction.straight) + createJunctionLabel(jid);

	const selectedTrackId = junction.branches ? junction.branches[selectedBranch] : undefined;
	const selectedPolyLine = selectedTrackId ? trackPolyLines.get(selectedTrackId) : undefined;
	if (selectedPolyLine)
		selectedPolyLine.setStyle({ color: 'steelblue', dashArray: null });

	const otherIndex = selectedBranch === 0 ? 1 : 0;
	const otherTrackId = junction.branches ? junction.branches[otherIndex] : undefined;
	const otherPolyLine = otherTrackId ? trackPolyLines.get(otherTrackId) : undefined;
	if (otherPolyLine)
		otherPolyLine
			.setStyle({ color: 'lightsteelblue', dashArray: "6 12" })
			.bringToBack();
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
		{ interactive: true, renderer: canvasRenderer })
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
		if (junctionsById.has(jid))
			updateJunctionOverlay(jid, state);
		else
			requestJunctionRefresh();
	}
}

/////////////////////
// route setting

const routeBanner = document.getElementById('routeBanner');
let routeBannerTimeout;
let routeStartTrackId = null;
let routeStartHighlight = null;
let routeHighlight = [];
let routeHighlightTimeout;
let routeShiftMode = false;
let routeShiftKeyDown = false;
let handbrakeMode = false;
let handbrakeKeyDown = false;
let trainInfoMode = false;

// Put the Shift-mode button into the sidebar tab strip itself (between the
// Loco control and Settings tabs). The sidebar API's "button" tab opens a
// click handler instead of a pane, so no extra panel is created.
sidebar.addPanel({
	id: 'routeShiftTab',
	tab: '<i class="fas fa-route"></i>',
	title: 'Routes (shift)',
	button: toggleRouteShiftMode,
});

// Handbrake mode tab: click a car on the map to apply/release its handbrake.
sidebar.addPanel({
	id: 'handbrakeTab',
	tab: '<i class="fas fa-stop-circle"></i>',
	title: 'Handbrake (ctrl)',
	button: toggleHandbrakeMode,
});

// Train information tab: click "Рассчитать", then pick a car on the map to
// get a per-destination summary of its coupled consist (without locomotives).
sidebar.addPanel({
	id: 'trainInfoTab',
	tab: '<i class="fas fa-info-circle"></i>',
	title: 'Информация о поезде',
	pane: `<div id="trainInfoPane">
		<button id="trainInfoCalculateButton" type="button">Рассчитать</button>
		<div id="trainInfoHint">Нажмите «Рассчитать», затем выберите вагон на карте. Локомотивы не учитываются.</div>
		<table id="trainInfoTable">
			<thead><tr><th>Назн</th><th>Кол-во в.</th><th>Масса</th><th>Длина</th><th>Стоим.</th></tr></thead>
			<tbody id="trainInfoTableBody"></tbody>
		</table>
	</div>`,
});

// Destination marks tab: per-station track number displayed next to car IDs.
sidebar.addPanel({
	id: 'destinationTab',
	tab: '<i class="fas fa-map-marker-alt"></i>',
	title: 'Назначение',
	pane: `<div id="destinationPane">
		<div id="destinationModeRow">
			<label for="destinationMode">Показывать:</label>
			<select id="destinationMode">
				<option value="station">Станция</option>
				<option value="mark">Разметка</option>
				<option value="carNumber">Номер вагона</option>
			</select>
		</div>
		<table id="destinationTable">
			<thead><tr><th>Станция</th><th>Разметка</th></tr></thead>
			<tbody id="destinationTableBody"></tbody>
		</table>
		<div id="destinationAddRow">
			<input id="destinationCustomName" type="text" placeholder="Своя станция" maxlength="32" autocomplete="off">
			<button id="destinationAddButton" type="button">Добавить</button>
		</div>
		<div id="destinationSaveRow">
			<input id="destinationSaveName" type="text" placeholder="Название (необязательно)" maxlength="80" autocomplete="off">
			<button id="destinationSaveButton" type="button">Сохранить разметку</button>
		</div>
		<div id="destinationFilesTitle">Сохранённые разметки</div>
		<div id="destinationFileList"></div>
	</div>`,
});

const routeShiftTabLink = document.querySelector('.leaflet-sidebar-tabs a[href="#routeShiftTab"]');
const routeShiftTab = routeShiftTabLink !== null ? routeShiftTabLink.parentElement : null;
const handbrakeTabLink = document.querySelector('.leaflet-sidebar-tabs a[href="#handbrakeTab"]');
const handbrakeTab = handbrakeTabLink !== null ? handbrakeTabLink.parentElement : null;
const trainInfoTabLink = document.querySelector('.leaflet-sidebar-tabs a[href="#trainInfoTab"]');
const trainInfoTab = trainInfoTabLink !== null ? trainInfoTabLink.parentElement : null;
const destinationTabLink = document.querySelector('.leaflet-sidebar-tabs a[href="#destinationTab"]');
const destinationTab = destinationTabLink !== null ? destinationTabLink.parentElement : null;
const settingsTabLink = document.querySelector('.leaflet-sidebar-tabs a[href="#settingsTab"]');
if (routeShiftTab !== null && settingsTabLink !== null)
	settingsTabLink.parentElement.parentElement.insertBefore(routeShiftTab, settingsTabLink.parentElement);
if (handbrakeTab !== null && settingsTabLink !== null)
	settingsTabLink.parentElement.parentElement.insertBefore(handbrakeTab, settingsTabLink.parentElement);
if (destinationTab !== null && settingsTabLink !== null)
	settingsTabLink.parentElement.parentElement.insertBefore(destinationTab, settingsTabLink.parentElement);
if (trainInfoTab !== null && destinationTab !== null && settingsTabLink !== null)
	settingsTabLink.parentElement.parentElement.insertBefore(trainInfoTab, destinationTab);

// Destination marks: station -> track/road number (01..99). Stored locally
// in the browser; the number is drawn next to the car ID on the map.
const DESTINATION_STORAGE_KEY = 'remoteDispatch.destinationMarks.v1';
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
		pendingDeleteButton.textContent = 'Удалить';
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
	button.textContent = 'Уверены?';
	button.classList.add('destinationDeleteArmed');
	pendingDeleteTimer = setTimeout(resetPendingDestinationDelete, 4000);
}

function deleteDestinationFile(name) {
	const url = new URL('/destination/delete', location);
	url.searchParams.set('name', name);

	fetch(url, { method: 'POST' })
		.then(response => {
			if (response.status === 403)
				throw new Error('Недостаточно прав: нужно право переключения стрелок');
			if (!response.ok)
				throw new Error(`Не удалось удалить файл (${response.status})`);
			showRouteBanner(`Файл <b>${name}</b> удалён`, 'ok', 3500);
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
		empty.textContent = 'Пока нет сохранённых разметок';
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
		copyButton.textContent = 'Скопировать';
		copyButton.addEventListener('click', () => copyDestinationFile(file.name));

		const deleteButton = document.createElement('button');
		deleteButton.type = 'button';
		deleteButton.className = 'destinationFileButton destinationDeleteButton';
		deleteButton.textContent = 'Удалить';
		deleteButton.addEventListener('click', () => handleDestinationDeleteClick(file.name, deleteButton));

		row.append(name, copyButton, deleteButton);
		container.appendChild(row);
	}
}

function loadDestinationFiles() {
	return fetch(new URL('/destination/files', location))
		.then(response => {
			if (!response.ok)
				throw new Error(`Не удалось получить список файлов (${response.status})`);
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
				throw new Error('Недостаточно прав: нужно право переключения стрелок');
			if (response.status === 409)
				throw new Error('Файл с таким названием уже есть — удалите его или введите другое');
			if (!response.ok)
				throw new Error(`Не удалось сохранить разметку (${response.status})`);
			const data = await response.json();
			if (nameInput !== null)
				nameInput.value = '';
			showRouteBanner(`Разметка сохранена: <b>${data.name}</b>`, 'ok', 4000);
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
				throw new Error(`Не удалось прочитать файл (${response.status})`);
			return response.json();
		})
		.then(data => {
			if (!data || typeof data !== 'object' || Array.isArray(data))
				throw new Error('Некорректный файл разметки');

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

			saveDestinationSettings();
			const select = document.getElementById('destinationMode');
			if (select !== null)
				select.value = destinationDisplayMode;
			renderDestinationTable();
			refreshAllDestinationMarks();
			showRouteBanner(`Разметка загружена из <b>${name}</b>`, 'ok', 4000);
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
		select.innerHTML = destinationMarkOptions(destinationMarks.get(station.id) || '');
		select.addEventListener('change', () => setDestinationMark(station.id, select.value));
		markCell.appendChild(select);

		row.append(nameCell, markCell);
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
		removeButton.title = 'Удалить станцию';
		removeButton.addEventListener('click', () => removeCustomStation(name));
		nameCell.appendChild(removeButton);

		const markCell = document.createElement('td');
		const select = document.createElement('select');
		select.innerHTML = destinationMarkOptions(destinationMarks.get(name) || '');
		select.addEventListener('change', () => setDestinationMark(name, select.value));
		markCell.appendChild(select);

		row.append(nameCell, markCell);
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

function addCustomStation() {
	const input = document.getElementById('destinationCustomName');
	if (!input)
		return;

	const name = input.value.trim();
	if (!name)
		return;

	if (gameStations.some(station => station.id === name) || customStations.includes(name)) {
		showRouteBanner(`Станция <b>${name}</b> уже есть в списке`, 'error', 4000);
		return;
	}

	customStations.push(name);
	saveDestinationSettings();
	renderDestinationTable();
	input.value = '';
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

const destinationAddButton = document.getElementById('destinationAddButton');
if (destinationAddButton !== null)
	destinationAddButton.addEventListener('click', addCustomStation);
const destinationCustomName = document.getElementById('destinationCustomName');
if (destinationCustomName !== null)
	destinationCustomName.addEventListener('keydown', event => {
		if (event.key === 'Enter') {
			event.preventDefault();
			addCustomStation();
		}
	});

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
	if (e.id === 'destinationTab')
		loadDestinationFiles();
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
			? 'Кликните по вагону на карте, чтобы рассчитать состав.'
			: 'Нажмите «Рассчитать», затем выберите вагон на карте. Локомотивы не учитываются.';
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
		trainInfoCell(formatTrainInfoNumber(length, false)),
		trainInfoCell(formatTrainInfoNumber(value, true)));
	body.appendChild(row);
}

function renderTrainInfo(data) {
	const body = document.getElementById('trainInfoTableBody');
	if (!body)
		return;

	body.innerHTML = '';

	const rows = data && Array.isArray(data.rows) ? data.rows : [];
	for (const row of rows)
		appendTrainInfoRow(body, row.station || '—', row.count, row.mass, row.length, row.value);

	const totals = data && data.totals
		? data.totals
		: { count: 0, mass: 0, length: 0, value: 0 };
	appendTrainInfoRow(body, 'Итог', totals.count, totals.mass, totals.length, totals.value, 'trainInfoTotalRow');

	const hint = document.getElementById('trainInfoHint');
	if (hint !== null)
		hint.textContent = 'Состав рассчитан. Кликните по другому вагону, чтобы обновить таблицу.';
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
				throw new Error(`Не удалось рассчитать состав (${response.status})`);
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

sidebar.on('content', e => {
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
	if (trainInfoMode)
		setTrainInfoMode(false);
});
sidebar.on('closing', () => {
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
	map.getContainer().classList.toggle('routeShiftOn', routeShiftMode || routeShiftKeyDown || handbrakeMode || handbrakeKeyDown || trainInfoMode);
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
	if (enabled && handbrakeMode)
		toggleHandbrakeMode();
	if (enabled && trainInfoMode)
		setTrainInfoMode(false);
	setRouteShiftMode(enabled);
	if (enabled) {
		showRouteBanner(
			'Routes (shift) is ON - click the start track' +
			'<span class="routeBanner-hint">Esc to turn off</span>',
			'info', 0);
	} else {
		// Turning the mode off also removes any route highlight.
		clearRouteSelection();
	}
}

function toggleHandbrakeMode() {
	handbrakeMode = !handbrakeMode;
	if (handbrakeMode && routeShiftMode)
		setRouteShiftMode(false);
	if (handbrakeMode && trainInfoMode)
		setTrainInfoMode(false);
	if (handbrakeTab !== null)
		handbrakeTab.classList.toggle('handbrakeActive', handbrakeMode);
	updateRouteCursor();
	if (handbrakeMode) {
		showRouteBanner(
			'Handbrake (ctrl) is ON - click a car to apply/release its handbrake' +
			'<span class="routeBanner-hint">Esc to turn off</span>',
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
	const speedText = `${carId} · ${speed.toFixed(1)} км/ч`;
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
				`Ручной тормоз ${data.applied ? 'зажат' : 'отпущен'}: <b>${carId}</b>`,
				data.applied ? 'ok' : 'info', 3000);
		})
		.catch(error => {
			console.error(`Failed to toggle handbrake for ${carId}:`, error);
			showRouteBanner(`Не удалось переключить ручной тормоз <b>${carId}</b>: ${error.message}`, 'error', 6000);
		});
}

function clearRouteHighlights() {
	clearTimeout(routeHighlightTimeout);
	if (routeStartHighlight !== null) {
		map.removeLayer(routeStartHighlight);
		routeStartHighlight = null;
	}
	routeHighlight.forEach(layer => map.removeLayer(layer));
	routeHighlight = [];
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
		.then(r => {
			if (r.status === 403)
				throw new Error('No permission to set routes');
			if (r.status === 404)
				return null;
			if (!r.ok)
				throw new Error(`Route request failed (${r.status})`);
			return r.json();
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

		routeHighlight = route.path
			.map(trackId => highlightTrack(trackId, '#3ddc97', 4))
			.filter(layer => layer !== null);
		// The green route highlight is informative only - hide it after a moment.
		routeHighlightTimeout = setTimeout(clearRouteHighlights, 3000);
		route.junctions.forEach(({ id, branch }) => updateJunctionOverlay(id, branch));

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
const signalIconAnchor = [12, 12];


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
	if (!aspect || aspect === 'OFF') {
		if (type == "Distant") return 'res/signals.distant_off.webp';
		return 'res/signals.off.webp';
	}

	if (type === "Distant") {
		// Distant signals do not have a manual image
		if (loggingEnabled)
			console.log("Signal is of type 'distant'")
		mode = "automatic";
	}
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

const signalIconBaseSize = { normal: [16, 80], distant: [16, 32] };
const signalIconMaxScale = 3; // cap: icons won't grow beyond 3× their base size

function getSignalIconSize(type) {
	const base = type === "Distant" ? signalIconBaseSize.distant : signalIconBaseSize.normal;
	const zoom = map.getZoom();
	const scale = zoom < initialZoom - 4 ? 1 / (2 ** (initialZoom - 4 - zoom)) : 1;
	const minScale = 1 / signalIconMaxScale; // floor so they don't vanish entirely
	const s = Math.max(scale, minScale);
	return [Math.round(base[0] * s), Math.round(base[1] * s)];
}

function getSignalIcon(aspect, mode, type) {
	const url = getSignalIconUrl(aspect, mode, type);
	const iconSize = getSignalIconSize(type);
	return L.icon({
		iconUrl: url,
		iconSize: iconSize,
		iconAnchor: signalIconAnchor,
	});
}

function createSignalMarker(signalId, signalData) {
	const aspect = signalData.CurrentAspectId || 'OFF';
	const mode = signalData.Mode || 'Automatic';
	const signalType = signalData.Type
	const position = signalData.Position;

	const marker = L.marker(position, {
		icon: getSignalIcon(aspect, mode, signalType),
		interactive: true,
		title: signalId,
		zIndexOffset: Math.floor(position[0] * 100000 + position[1] * 100000),
	})
		.bindPopup(() => buildSignalPopup(signalId, signalType), { maxWidth: 260 })
		.addTo(map);

	signalMarkers.set(signalId, { marker, aspect, mode, type: signalType });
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

	if (signalType == "Distant") {
		const el = document.createElement('strong');
		el.style.fontSize = '1.1em';
		el.textContent = signalId;
		return el;
	}

	// If mode is not known, assume manual
	const isManual = state.mode === 'Manual';
	// Get valid aspects
	var validTypeAspects = [
		{ "aspect": "S2", "name": "Clear" },
		{ "aspect": "S4", "name": "Expect Caution" },
		{ "aspect": "S6", "name": "Caution" },
		{ "aspect": "S1", "name": "Stop" },
		{ "aspect": "S1c", "name": "Stop, train crossing" }
	]

	const container = document.createElement('div');
	container.style.cssText = 'min-width:200px;font-family:sans-serif';
	container.innerHTML = `
		<strong style="font-size:1.1em">${signalId}</strong>
			<div style="margin:6px 0">
				Mode: <strong id="sig-mode-label-${makeSafeSignalId(signalId)}">${state.mode}</strong>
			</div>
			<label style="display:flex;align-items:center;gap:6px;margin-bottom:10px;cursor:pointer">
				<input type="checkbox" id="sig-manual-${makeSafeSignalId(signalId)}" ${isManual ? 'checked' : ''}>
				Manual control
			</label>
			<div id="sig-aspect-row-${makeSafeSignalId(signalId)}" style="display:${isManual ? 'block' : 'none'}">
				<div style="margin-bottom:4px">Set aspect:</div>
				<select id="sig-aspect-select-${makeSafeSignalId(signalId)}" style="width:100%;margin-bottom:8px;max-height:120px;overflow-y:auto">
					${validTypeAspects.map(a =>
		`<option value="${a.aspect}" ${a.aspect === state.aspect ? 'selected' : ''}>${a.name}</option>`
	).join('')}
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
				.then(ok => {
					if (ok) {
						const entry = signalMarkers.get(signalId);
						if (entry) {
							entry.mode = newMode;
							entry.marker.setIcon(getSignalIcon(entry.aspect, entry.mode, signalType));
						}
						const modeLabel = container.querySelector(`#sig-mode-label-${makeSafeSignalId(signalId)}`);
						if (modeLabel) modeLabel.textContent = newMode;
						const aspectRow = container.querySelector(`#sig-aspect-row-${makeSafeSignalId(signalId)}`);
						if (aspectRow) aspectRow.style.display = e.target.checked ? 'block' : 'none';
						setSignalStatus(signalId, container, `Mode set to ${newMode}.`);
					} else {
						setSignalStatus(signalId, container, 'Failed to set mode.', true);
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
				.then(ok => {
					setSignalStatus(signalId, container,
						ok ? `Aspect set to ${aspect}.` : 'Failed to set aspect.', !ok);
					if (ok) {
						const entry = signalMarkers.get(signalId);
						if (entry) {
							entry.aspect = aspect;
							entry.marker.setIcon(getSignalIcon(entry.aspect, entry.mode, signalType));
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
			if (r.ok || r.status === 204) return true;

			if (r.status === 403) console.warn('No permission to control signal #' + signalId);
			else if (r.status === 404) console.warn('Signal not found: #' + signalId);
			else if (r.status === 400) console.warn('Bad request when controlling signal ' + signalId);
			else if (r.status === 401) console.warn('Unauthorized to control signal ' + signalId);
			else if (r.status >= 500) console.warn('Server error (' + r.status + ') when controlling signal ' + signalId);

			return false;
		})
		.catch(err => {
			console.error(`Failed to control signal #${signalId}:`, err);
			return false;
		});
}

function updateAllSignals(signalsData) {
	Object.entries(signalsData).forEach(([signalId, signalData]) => {
		if (loggingEnabled)
			console.log(`Updating signal ${signalId} with aspect ${signalData.CurrentAspectId} and mode ${signalData.Mode}`);
		const existing = signalMarkers.get(signalId);
		if (!existing)
			return;

		const aspect = signalData.CurrentAspectId || 'OFF';
		const mode = signalData.Mode ?? existing.mode;

		const aspectChanged = existing.aspect !== aspect;
		const modeChanged = existing.mode !== mode;

		// Update state first so setIcon uses the correct aspect+mode combination
		if (aspectChanged) existing.aspect = aspect;
		if (modeChanged) existing.mode = mode;

		// Regenerate icon whenever aspect OR mode changes (both affect the icon URL)
		if (aspectChanged || modeChanged) {
			existing.marker.setIcon(getSignalIcon(existing.aspect, existing.mode, signalData.Type));
		}

		// If the popup is currently open, patch the DOM directly so it stays live
		if ((aspectChanged || modeChanged) && existing.marker.isPopupOpen()) {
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
function updateLocoList() {
	for (const elem of Array.from(locoIdSelect.children))
		elem.remove();
	const locoIds = Array.from(allCarData.entries())
		.filter(([_, carData]) => carData.canBeControlled)
		.map(([id, _]) => id.slice(2));
	locoIds.sort();
	for (const id of locoIds) {
		const option = document.createElement('option');
		option.textContent = id;
		locoIdSelect.appendChild(option);
	}
}

function isReverserButtonActive(faButton) {
	return faButton.querySelector('svg').getAttribute('data-prefix') == 'fas';
}

function updateReverserButtons(reverser) {
	const reverseButton = document.querySelector('#locoControlReverserReverseButton svg');
	const newReverseStyle = reverser < 0.5 ? 'fas' : 'far';
	if (reverseButton.getAttribute('data-prefix') != newReverseStyle)
		reverseButton.setAttribute('data-prefix', newReverseStyle);

	const forwardButton = document.querySelector('#locoControlReverserForwardButton svg');
	const newForwardStyle = reverser > 0.5 ? 'fas' : 'far';
	if (forwardButton.getAttribute('data-prefix') != newForwardStyle)
		forwardButton.setAttribute('data-prefix', newForwardStyle);
}

const locoBrakePipeDisplay = document.getElementById('locoControlBrakePipe');
const locoSpeedDisplay = document.getElementById('locoControlForwardSpeed');
const locoTrainBrakeInput = document.getElementById('locoControlTrainBrakeInput');
const locoIndependentBrakeInput = document.getElementById('locoControlIndependentBrakeInput');
const locoReverserReverseButton = document.getElementById('locoControlReverserReverseButton');
const locoReverserForwardButton = document.getElementById('locoControlReverserForwardButton');
const locoThrottleInput = document.getElementById('locoControlThrottleInput');
const locoControlCoupleButton = document.getElementById('locoControlCoupleButton');
const locoControlUncoupleButton = document.getElementById('locoControlUncoupleButton');
const locoControlUncoupleSelect = document.getElementById('locoControlUncoupleSelect');

function updateCouplingControls(carData) {
	const canCouple = carData.canCouple;
	const carsInFront = carData.carsInFront;
	const carsInRear = carData.carsInRear;

	locoControlCoupleButton.disabled = !canCouple;
	locoControlUncoupleButton.disabled = carsInFront === 0 && carsInRear === 0;

	if (locoControlUncoupleSelect.childElementCount == carsInFront + carsInRear) {
		return;
	}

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

function getControlledLocoData() {
	const guid = getControlledLocoGuid();
	if (guid) {
		return fetch(`/car/${guid}`, location)
			.then(resp => resp.json());
	}
}

let locoTrainBrakeEditing = false;
let locoIndependentBrakeEditing = false;
let locoThrottleEditing = false;

function updateLocoTrainBrakeInput(carData) {
	if (locoTrainBrakeEditing)
		return;
	locoTrainBrakeInput.value = carData.trainBrake * 100;
}

function updateLocoIndependentBrakeInput(carData) {
	if (locoIndependentBrakeEditing)
		return;
	locoIndependentBrakeInput.value = carData.independentBrake * 100;
}

function updateLocoThrottleInput(carData) {
	if (locoThrottleEditing)
		return;
	locoThrottleInput.value = carData.throttle * 100;
}

function updateLocoDisplay() {
	getControlledLocoData()
		.then(carData => {
			locoBrakePipeDisplay.textContent = carData.brakePipe.toFixed(1);
			locoSpeedDisplay.textContent = carData.forwardSpeed.toFixed(0);
			updateLocoTrainBrakeInput(carData);
			updateLocoIndependentBrakeInput(carData);
			updateReverserButtons(carData.reverser);
			updateLocoThrottleInput(carData);
			updateCouplingControls(carData);
		});
}

let locoControlRefreshIntervalId;
locoIdSelect.addEventListener('change', updateLocoDisplay);
sidebar.on("content", e => {
	clearInterval(locoControlRefreshIntervalId);
	if (e.id == "locoControlTab") {
		locoControlRefreshIntervalId = setInterval(updateLocoDisplay, 1000 / 9);
	}
});
sidebar.on("closing", e => {
	clearInterval(locoControlRefreshIntervalId);
	locoControlRefreshIntervalId = undefined;
})

function sendLocoCommand(command) {
	const guid = getControlledLocoGuid();
	if (guid) {
		fetch(new URL(`/car/${guid}/control?${command}`, location), { method: 'POST' });
	}
}

function rangeCommandSender(parameter) {
	return e => sendLocoCommand(`${parameter}=${e.target.value / 100}`);
}

locoTrainBrakeInput.addEventListener('input', rangeCommandSender('trainBrake'));
locoIndependentBrakeInput.addEventListener('input', rangeCommandSender('independentBrake'));
locoReverserReverseButton.addEventListener('click', e =>
	sendLocoCommand(`reverser=${isReverserButtonActive(locoReverserReverseButton) ? 0.5 : 0}`));
locoReverserForwardButton.addEventListener('click', e =>
	sendLocoCommand(`reverser=${isReverserButtonActive(locoReverserForwardButton) ? 0.5 : 1}`));
locoThrottleInput.addEventListener('input', rangeCommandSender('throttle'));
locoControlCoupleButton.addEventListener('click', e =>
	sendLocoCommand('couple=0'));
locoControlUncoupleButton.addEventListener('click', e =>
	sendLocoCommand(`uncouple=${locoControlUncoupleSelect.value}`));

locoTrainBrakeInput.addEventListener("mousedown", () => locoTrainBrakeEditing = true);
locoTrainBrakeInput.addEventListener("mouseup", () => {
	locoTrainBrakeEditing = false;
	updateLocoDisplay();
});
locoIndependentBrakeInput.addEventListener("mousedown", () => locoIndependentBrakeEditing = true);
locoIndependentBrakeInput.addEventListener("mouseup", () => {
	locoIndependentBrakeEditing = false;
	updateLocoDisplay();
});
locoThrottleInput.addEventListener("mousedown", () => locoThrottleEditing = true);
locoThrottleInput.addEventListener("mouseup", () => {
	locoThrottleEditing = false;
	updateLocoDisplay();
});


/////////////////////
// cars

const carWidthMeters = 3;
const carWidthPx = 20;
const svgPixelsPerMeter = carWidthPx / 3;

const allCarData = new Map();
const carMarkers = new Map();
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
	marker.setBounds(getCarOverlayBounds(carId, carData));
	marker.setRotationAngle(carData.rotation - 90);

	// Replacing innerHTML on every position update removes the element the
	// pointer is currently over. Moving cars then swallow every other click
	// (especially in handbrake mode). Only rebuild the SVG when the rendered
	// content actually changed; position/rotation are updated above.
	const html = createCarShape(carId, carData) + createCarLabel(carId, carData);
	const element = marker.getElement();
	if (carHtmlCache.get(carId) !== html || element.childElementCount === 0) {
		element.innerHTML = html;
		carHtmlCache.set(carId, html);
	}
	updateCarColor(carId);
}

function getCarOverlayBounds(carId, carData) {
	const position = carData.position;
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
		{ interactive: true, bubblingMouseEvents: false })
		.addEventListener('click', e => {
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

	// Refresh signal icons so their size tracks the current zoom level
	signalMarkers.forEach(({ marker, aspect, mode, type }) => {
		marker.setIcon(getSignalIcon(aspect, mode, type));
	});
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

const RECENT_GOTO_STORAGE_KEY = 'remoteDispatch.recentGoTo.v1';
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

	// Signals — search by signal ID
	for (const [signalId] of signalMarkers) {
		if (signalId.toLowerCase().includes(q))
			results.push({
				label: `[S] ${signalId}`,
				go() {
					stopFollowing();
					map.setView(signalMarkers.get(signalId).marker.getLatLng(), initialZoom);
				}
			});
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
		appendSearchSection('Недавние');
		for (const item of recentItems)
			appendSearchItem(item.label, item.go, false);
	}

	if (stationValidators.length > 0) {
		appendSearchSection('Валидаторы станций');
		for (const validator of stationValidators)
			appendSearchItem(validatorDisplayLabel(validator), () => focusValidator(validator), false);
	}

	if (playerMarkers.size > 0) {
		appendSearchSection('Игроки');
		const playerIds = Array.from(playerMarkers.keys()).sort((a, b) => a.localeCompare(b));
		for (const playerId of playerIds)
			appendSearchItem(playerDisplayLabel(playerId), () => focusPlayer(playerId), false);
	}

	if (resultsList.childElementCount === 0)
		appendSearchSection('Нет данных');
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
		appendSearchSection('Ничего не найдено');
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

function updateOnce() {
	updateStart = performance.now();
	return fetch(new URL(`/updates/${sessionId}`, location))
		.then(resp => {
			if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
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
		})
		.then(_ => {
			const timeToNextUpdate = (updateStart + updateInterval) - performance.now();
			setTimeout(updateLoop, timeToNextUpdate);
		});
}

/////////////////////
// signal visibility

const validYards = new Set([
	'IMW', 'MF', 'CP', 'CW', 'SW', 'FRS', 'OWC', 'FM', 'SM', 'FRC',
	'OR', 'FF', 'IME', 'MB', 'OWN', 'GF', 'CME', 'HB', 'CS', 'CMS'
]);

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

function applySignalVisibility() {
	signalMarkers.forEach(({ marker, type }, signalId) => {
		const yard = yardFromSignalId(signalId);
		const yardVisible = yard ? (signalVisibility.yards[yard] ?? true) : true;
		const distantVisible = type === 'Distant' ? signalVisibility.distant : true;
		const visible = signalVisibility.show
			&& signalVisibility.all
			&& yardVisible
			&& distantVisible;

		if (visible) {
			if (!map.hasLayer(marker)) marker.addTo(map);
		} else {
			if (map.hasLayer(marker)) marker.remove();
		}
	});
}

function buildSignalsSidebar(installed) {
	const content = document.getElementById('signals-sidebar-content');
	if (!content) return;

	if (!installed) {
		content.innerHTML = '<p style="margin:12px 16px;color:#888;font-style:italic;">Signals mod not installed.</p>';
		return;
	}

	const presentYards = [...new Set(
		[...signalMarkers.keys()].map(yardFromSignalId).filter(y => y && validYards.has(y))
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
				createSignalMarker(signalId, signalData));
		}
	});

signalsReady.then(_ => {
	buildSignalsSidebar(signalsInstalled);
	updateLoop();
});
